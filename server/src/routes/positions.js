import { Router } from 'express';
import { z } from 'zod';
import { db } from '../config/database.js';
import { authenticate } from '../middleware/auth.js';
import { requireAdmin } from '../middleware/auth.js';
import { validate } from '../middleware/validate.js';
import { AppError } from '../middleware/errorHandler.js';
import { logAudit } from '../services/auditLogger.js';
import { calculateCollateral, calculateBreakEven, calculateMaxProfit, calculateStockCollateral, calculateStockBreakEven, calculateProfitCapturedPct, calculateCallBreakEven, calculateOptionDistancePct, calculateCalledAway, uncoveredShares } from '../services/pnlEngine.js';
import { notifyAllInvestors } from '../services/notificationEngine.js';
import { refreshAllPrices } from '../services/priceService.js';
import { syncBrokerTrades } from '../services/brokerTradeSync.js';
import { insertAndFetch, updateAndFetch } from '../utils/dbHelpers.js';
const router = Router();

const baseTicker = (ticker) => String(ticker || '').replace(/\s+(PUT|CALL|P|C)$/i, '').trim().toUpperCase();
const optionLabel = (p) => (p.option_type === 'call' ? 'Covered Call' : 'Put');

// The open share position that covers a new call: the requested one, else the first with enough uncovered shares.
async function findCoverStock(ticker, contracts, preferredId, ignoreCallId = null) {
    const base = baseTicker(ticker);
    const stocks = (await db('positions').where({ position_type: 'stock' }).whereIn('status', ['OPEN', 'MONITORING']))
        .filter((st) => baseTicker(st.ticker) === base && (!preferredId || st.id === preferredId));
    const needed = contracts * 100;
    let free = 0;
    for (const st of stocks) {
        const calls = await db('positions').where({ covers_position_id: st.id, option_type: 'call' }).whereIn('status', ['OPEN', 'MONITORING'])
            .modify((q) => { if (ignoreCallId) q.whereNot('id', ignoreCallId); });
        const left = uncoveredShares(st.shares, calls);
        if (left >= needed) return st;
        free += Math.max(left, 0);
    }
    throw new AppError(`A covered call on ${base} needs ${needed} shares the fund holds and has not already written calls on; ${free} available. Add the ${base} share position first.`, 400);
}

// Helper: compute unrealized P&L and distance_to_strike for a position
// stockPriceMap is optional — if provided, uses it for distance_to_strike
function addComputedFields(pos, stockPriceMap) {
    const p = { ...pos };
    if (p.current_price != null) {
        if (p.position_type === 'stock' && p.shares) {
            p.unrealized_pnl = Math.round(((parseFloat(p.current_price) - parseFloat(p.cost_basis)) * p.shares) * 100) / 100;
        } else if (p.position_type === 'option' && p.contracts > 0) {
            const fees = (parseFloat(p.commission) || 0) + (parseFloat(p.platform_fee) || 0);
            p.unrealized_pnl = Math.round((parseFloat(p.premium_received) - fees - (parseFloat(p.current_price) * p.contracts * 100)) * 100) / 100;
            p.profit_captured_pct = calculateProfitCapturedPct(p.premium_received, p.current_price, p.contracts);
        } else {
            p.unrealized_pnl = null;
        }
    } else {
        p.unrealized_pnl = null;
    }

    // Compute distance_to_strike from cached stock price
    if (stockPriceMap && p.position_type === 'option') {
        const symbol = p.ticker.replace(/\s+(PUT|CALL|P|C)$/i, '').trim().toUpperCase();
        const stockPrice = stockPriceMap.get(symbol);
        if (stockPrice && stockPrice > 0) {
            p.distance_to_strike = calculateOptionDistancePct(stockPrice, p.strike_price, p.option_type);
            p.stock_price = stockPrice;
        }
    }

    return p;
}

// Helper: load stock prices from market_data_cache for a list of positions
async function loadStockPrices(positions) {
    const symbols = [...new Set(positions.map(p =>
        p.ticker.replace(/\s+(PUT|CALL|P|C)$/i, '').trim().toUpperCase()
    ).filter(s => s))];

    if (symbols.length === 0) return new Map();

    const cached = await db('market_data_cache')
        .whereIn('ticker', symbols)
        .select('ticker', 'current_price');

    const map = new Map();
    for (const row of cached) {
        map.set(row.ticker, parseFloat(row.current_price));
    }
    return map;
}

// Validation schemas
const createPositionSchema = z.object({
    ticker: z.string().min(1, 'Ticker is required'),
    position_type: z.enum(['option', 'stock']).optional().default('option'),
    option_type: z.enum(['put', 'call']).optional().default('put'),
    covers_position_id: z.number().int().optional(),
    strike_price: z.number().positive('Strike price must be positive'),
    premium_received: z.number().min(0, 'Premium must be non-negative'),
    contracts: z.number().int().min(0).optional().default(1),
    expiration_date: z.string().optional(),
    open_date: z.string().optional(),
    implied_volatility: z.number().optional(),
    notes: z.string().optional(),
    shares: z.number().int().min(1).optional(),
    cost_basis: z.number().positive().optional(),
    assigned_from_id: z.number().int().optional(),
    commission: z.number().min(0).optional().default(0),
    platform_fee: z.number().min(0).optional().default(0),
    status: z.enum(['OPEN', 'MONITORING']).optional().default('OPEN'),
});
const updatePositionSchema = z.object({
    ticker: z.string().min(1).optional(),
    strike_price: z.number().positive().optional(),
    premium_received: z.number().min(0).optional(), // 0 for share positions
    contracts: z.number().int().min(1).optional(),
    expiration_date: z.string().optional(),
    open_date: z.string().optional(),
    close_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    implied_volatility: z.number().optional(),
    notes: z.string().optional(),
    status: z.string().optional(),
    current_price: z.number().optional(),
    commission: z.number().min(0).optional(),
    platform_fee: z.number().min(0).optional(),
    realized_pnl: z.number().optional(),
});
const resolvePositionSchema = z.object({
    resolution_type: z.enum(['expired_worthless', 'assigned', 'called_away', 'bought_to_close', 'rolled', 'sold']),
    close_premium: z.number().optional(),
    realized_pnl: z.number(),
    commission: z.number().min(0).optional(),
    platform_fee: z.number().min(0).optional(),
});
const rollPositionSchema = z.object({
    ticker: z.string().optional(),
    close_premium: z.number().min(0, 'Buy-back price must be non-negative'),
    strike_price: z.number().positive(),
    premium_received: z.number().positive(),
    contracts: z.number().int().min(1).optional(),
    expiration_date: z.string().min(1),
    notes: z.string().optional(),
    commission: z.number().min(0).optional().default(0),
    platform_fee: z.number().min(0).optional().default(0),
});
// GET / — List positions (paginated)
router.get('/', authenticate, async (req, res, next) => {
    try {
        const { status, ticker, position_type, page = '1', limit = '20' } = req.query;
        const pageNum = Math.max(1, parseInt(page, 10) || 1);
        const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
        const offset = (pageNum - 1) * limitNum;
        let query = db('positions');
        let countQuery = db('positions');
        if (status) {
            query = query.where('status', status);
            countQuery = countQuery.where('status', status);
        } else {
            // "All" tab excludes MONITORING — those are watch-only, not real positions
            query = query.whereNot('status', 'MONITORING');
            countQuery = countQuery.whereNot('status', 'MONITORING');
        }
        if (ticker) {
            query = query.where('ticker', ticker.toUpperCase());
            countQuery = countQuery.where('ticker', ticker.toUpperCase());
        }
        if (position_type) {
            query = query.where('position_type', position_type);
            countQuery = countQuery.where('position_type', position_type);
        }
        const [{ count }] = await countQuery.count('* as count');
        const total = parseInt(count, 10);
        const rawPositions = await query
            .orderBy('created_at', 'desc')
            .limit(limitNum)
            .offset(offset);
        const stockPriceMap = await loadStockPrices(rawPositions);
        const positions = rawPositions.map(p => addComputedFields(p, stockPriceMap));
        res.json({
            positions,
            pagination: {
                page: pageNum,
                limit: limitNum,
                total,
                pages: Math.ceil(total / limitNum),
            },
        });
    }
    catch (error) {
        next(error);
    }
});
// POST /refresh-prices — Refresh market prices for all open positions (admin only)
router.post('/refresh-prices', authenticate, requireAdmin, async (req, res) => {
    const sync = await syncBrokerTrades(req.user.id);
    const result = await refreshAllPrices();
    res.json({
        message: `Refreshed prices for ${result.prices.length} tickers, updated ${result.updated} positions`,
        ...result,
        sync,
    });
});
// GET /:id — Get position detail with timeline
router.get('/:id', authenticate, async (req, res, next) => {
    try {
        const { id } = req.params;
        const position = await db('positions').where({ id }).first();
        if (!position) {
            throw new AppError('Position not found', 404);
        }
        const stockPriceMap = await loadStockPrices([position]);
        res.json(addComputedFields(position, stockPriceMap));
    }
    catch (error) {
        next(error);
    }
});
// POST / — Create position (admin only)
router.post('/', authenticate, requireAdmin, validate(createPositionSchema), async (req, res, next) => {
    try {
        const { ticker, position_type, option_type = 'put', covers_position_id, strike_price, premium_received, contracts, expiration_date, open_date, implied_volatility, notes, shares, cost_basis, assigned_from_id, commission = 0, platform_fee = 0, status = 'OPEN', } = req.body;
        let collateral, break_even, max_profit;
        if (position_type === 'stock') {
            const stockShares = shares || (contracts * 100);
            const stockCostBasis = cost_basis || strike_price;
            collateral = calculateStockCollateral(stockShares, stockCostBasis);
            break_even = calculateStockBreakEven(stockCostBasis, premium_received || 0, stockShares);
            max_profit = 0; // Unlimited for stocks, stored as 0
            const position = await insertAndFetch('positions', {
                ticker: ticker.toUpperCase(),
                position_type: 'stock',
                strike_price: stockCostBasis,
                premium_received: premium_received || 0,
                commission,
                platform_fee,
                contracts: 0,
                shares: stockShares,
                cost_basis: stockCostBasis,
                expiration_date: null,
                open_date: open_date || new Date().toISOString().split('T')[0],
                notes: notes || null,
                collateral,
                break_even,
                max_profit,
                status,
                created_by: req.user.id,
                assigned_from_id: assigned_from_id || null,
            });
            await logAudit({
                userId: req.user.id,
                action: 'position_created',
                entityType: 'position',
                entityId: position.id,
                newValues: position,
                ipAddress: req.ip,
            });
            await notifyAllInvestors('position_opened', `New Stock Position: ${ticker.toUpperCase()} (${stockShares} shares)`, `Stock position opened at $${stockCostBasis.toFixed(2)} cost basis.`, { position_id: position.id });
            return res.status(201).json(position);
        }
        // Default: option position — a cash-secured put, or a call covered by shares the fund holds
        const isCall = option_type === 'call';
        if (!expiration_date) throw new AppError('Expiration date is required', 400);
        const cover = isCall ? await findCoverStock(ticker, contracts, covers_position_id) : null;
        collateral = isCall ? 0 : calculateCollateral(strike_price, contracts);
        break_even = isCall
            ? calculateCallBreakEven(strike_price, premium_received, contracts, commission, platform_fee)
            : calculateBreakEven(strike_price, premium_received, contracts, commission, platform_fee);
        max_profit = calculateMaxProfit(premium_received, commission, platform_fee);
        const position = await insertAndFetch('positions', {
            ticker: ticker.toUpperCase(),
            position_type: 'option',
            option_type,
            covers_position_id: cover?.id ?? null,
            strike_price,
            premium_received,
            commission,
            platform_fee,
            contracts,
            expiration_date,
            open_date: open_date || new Date().toISOString().split('T')[0],
            implied_volatility: implied_volatility || null,
            notes: notes || null,
            collateral,
            break_even,
            max_profit,
            status,
            created_by: req.user.id,
        });
        await logAudit({
            userId: req.user.id,
            action: 'position_created',
            entityType: 'position',
            entityId: position.id,
            newValues: position,
            ipAddress: req.ip,
        });
        await notifyAllInvestors('position_opened', `New Position: ${baseTicker(ticker)} $${strike_price} ${optionLabel(position)}`,
            isCall
                ? `${contracts} call contract(s) written against ${contracts * 100} ${baseTicker(ticker)} shares the fund holds, $${premium_received.toFixed(2)} premium received.`
                : `${contracts} contract(s) opened with $${premium_received.toFixed(2)} premium received.`,
            { position_id: position.id });
        res.status(201).json(position);
    }
    catch (error) {
        next(error);
    }
});
// PUT /:id — Update position (admin only)
router.put('/:id', authenticate, requireAdmin, validate(updatePositionSchema), async (req, res, next) => {
    try {
        const { id } = req.params;
        const existing = await db('positions').where({ id }).first();
        if (!existing) {
            throw new AppError('Position not found', 404);
        }
        const updates = { ...req.body };
        if (updates.expiration_date === '') delete updates.expiration_date; // share positions have none
        if (updates.close_date && existing.status !== 'RESOLVED') {
            throw new AppError('Only a resolved position has a close date', 400);
        }
        // Recalculate computed fields if relevant fields changed
        const comm = Number(updates.commission ?? existing.commission ?? 0);
        const fee = Number(updates.platform_fee ?? existing.platform_fee ?? 0);
        const changed = updates.strike_price || updates.premium_received || updates.contracts || updates.commission != null || updates.platform_fee != null;
        if (existing.position_type === 'stock') {
            // The edit form sends cost basis as strike_price and shares as contracts.
            const shares = Number(updates.contracts ?? existing.shares);
            const cost = Number(updates.strike_price ?? existing.cost_basis);
            delete updates.contracts;
            if (changed) {
                updates.shares = shares;
                updates.cost_basis = cost;
                updates.strike_price = cost;
                updates.collateral = calculateStockCollateral(shares, cost);
                // Keep any premium credit from the assigned put; only the cost moves.
                const credit = Number(existing.cost_basis) - Number(existing.break_even ?? existing.cost_basis);
                updates.break_even = Math.round((cost - (Number.isFinite(credit) ? credit : 0)) * 100) / 100;
            }
        } else if (changed) {
            const strike = Number(updates.strike_price ?? existing.strike_price);
            const premium = Number(updates.premium_received ?? existing.premium_received);
            const contracts = Number(updates.contracts ?? existing.contracts);
            const isCall = existing.option_type === 'call';
            updates.collateral = isCall ? 0 : calculateCollateral(strike, contracts);
            updates.break_even = isCall
                ? calculateCallBreakEven(strike, premium, contracts, comm, fee)
                : calculateBreakEven(strike, premium, contracts, comm, fee);
            updates.max_profit = calculateMaxProfit(premium, comm, fee);
        }
        const updated = await db.transaction(async (trx) => {
            await trx('positions').where({ id }).update(updates);
            // The realized P&L belongs to the day the position closed.
            if (updates.close_date) {
                await trx('pnl_records').where({ position_id: id, pnl_type: 'realized' }).update({ record_date: updates.close_date });
            }
            return trx('positions').where({ id }).first();
        });
        await logAudit({
            userId: req.user.id,
            action: 'position_updated',
            entityType: 'position',
            entityId: parseInt(id, 10),
            oldValues: existing,
            newValues: updated,
            ipAddress: req.ip,
        });
        res.json(updated);
    }
    catch (error) {
        next(error);
    }
});
// DELETE /:id — Delete position (admin only, only if OPEN)
router.delete('/:id', authenticate, requireAdmin, async (req, res, next) => {
    try {
        const { id } = req.params;
        const position = await db('positions').where({ id }).first();
        if (!position) {
            throw new AppError('Position not found', 404);
        }
        if (!['OPEN', 'MONITORING'].includes(position.status)) {
            throw new AppError('Only OPEN or MONITORING positions can be deleted', 400);
        }
        if (await db('positions').where({ covers_position_id: id }).first()) {
            throw new AppError('These shares are linked to a covered call; delete or resolve the call first', 400);
        }
        await db('positions').where({ id }).del();
        await logAudit({
            userId: req.user.id,
            action: 'position_deleted',
            entityType: 'position',
            entityId: parseInt(id, 10),
            oldValues: position,
            ipAddress: req.ip,
        });
        res.json({ message: 'Position deleted successfully' });
    }
    catch (error) {
        next(error);
    }
});
// POST /:id/resolve — Resolve position (admin only)
router.post('/:id/resolve', authenticate, requireAdmin, validate(resolvePositionSchema), async (req, res, next) => {
    try {
        const { id } = req.params;
        const { resolution_type, close_premium, realized_pnl, commission, platform_fee } = req.body;
        const position = await db('positions').where({ id }).first();
        if (!position) {
            throw new AppError('Position not found', 404);
        }
        if (position.status === 'RESOLVED') {
            throw new AppError('Position is already resolved', 400);
        }
        const isCall = position.position_type === 'option' && position.option_type === 'call';
        // An exercised covered call is "called away" (the shares are sold at the strike), never "assigned"
        const resolution = isCall && resolution_type === 'assigned' ? 'called_away' : resolution_type;
        if (resolution === 'called_away' && !isCall) {
            throw new AppError('Only a covered call can be called away', 400);
        }
        if (position.position_type === 'stock' && await db('positions').where({ covers_position_id: id, option_type: 'call' }).whereIn('status', ['OPEN', 'MONITORING']).first()) {
            throw new AppError('A covered call is still open on these shares; buy it back or resolve it as called away first', 400);
        }
        let cover = null;
        let calledAway = null;
        if (resolution === 'called_away') {
            cover = position.covers_position_id ? await db('positions').where({ id: position.covers_position_id }).first() : null;
            if (!cover || !['OPEN', 'MONITORING'].includes(cover.status)) {
                throw new AppError('The shares covering this call are no longer open', 400);
            }
            calledAway = calculateCalledAway(parseFloat(position.strike_price), position.contracts, parseFloat(cover.cost_basis));
            if (cover.shares < calledAway.shares) {
                throw new AppError(`The covering position holds ${cover.shares} shares; ${calledAway.shares} would be called away`, 400);
            }
        }
        const closeDate = new Date().toISOString().split('T')[0];
        const updateFields = {
            status: 'RESOLVED',
            resolution_type: resolution,
            close_premium: close_premium ?? null,
            close_date: closeDate,
            realized_pnl,
        };
        if (commission != null) updateFields.commission = commission;
        if (platform_fee != null) updateFields.platform_fee = platform_fee;
        const updated = await updateAndFetch('positions', { id }, updateFields);
        // Create P&L record
        await db('pnl_records').insert({
            position_id: parseInt(id, 10),
            pnl_amount: realized_pnl,
            pnl_type: 'realized',
            record_date: closeDate,
            description: `Position resolved: ${resolution}`,
            created_by: req.user.id,
        });
        await logAudit({
            userId: req.user.id,
            action: 'position_resolved',
            entityType: 'position',
            entityId: parseInt(id, 10),
            oldValues: { status: position.status },
            newValues: { status: 'RESOLVED', resolution_type: resolution, realized_pnl, close_date: closeDate },
            ipAddress: req.ip,
        });
        const what = position.position_type === 'stock' ? `${baseTicker(position.ticker)} shares` : `${baseTicker(position.ticker)} $${position.strike_price} ${optionLabel(position)}`;
        await notifyAllInvestors('position_resolved', `Position Resolved: ${what}`, `Resolution: ${resolution.replace(/_/g, ' ')}. Realized P&L: $${realized_pnl.toFixed(2)}.`, { position_id: parseInt(id, 10), resolution_type: resolution, realized_pnl });
        let soldStock = null;
        if (calledAway) {
            // Sell the covering shares at the strike: the whole position, or split off the part that was called
            const sold = { status: 'RESOLVED', resolution_type: 'called_away', close_premium: parseFloat(position.strike_price), close_date: closeDate, realized_pnl: calledAway.realized_pnl };
            if (cover.shares === calledAway.shares) {
                soldStock = await updateAndFetch('positions', { id: cover.id }, sold);
            }
            else {
                const left = cover.shares - calledAway.shares;
                const costBasis = parseFloat(cover.cost_basis);
                await db('positions').where({ id: cover.id }).update({ shares: left, collateral: calculateStockCollateral(left, costBasis) });
                soldStock = await insertAndFetch('positions', {
                    ticker: cover.ticker, position_type: 'stock', strike_price: cover.strike_price, premium_received: 0, contracts: 0,
                    shares: calledAway.shares, cost_basis: cover.cost_basis, expiration_date: null, open_date: cover.open_date,
                    collateral: calculateStockCollateral(calledAway.shares, costBasis), break_even: cover.break_even, max_profit: 0,
                    assigned_from_id: cover.assigned_from_id, notes: `${calledAway.shares} of the shares in #${cover.id}, called away by call #${id}`,
                    created_by: req.user.id, ...sold,
                });
            }
            await db('positions').where({ id }).update({ assigned_to_id: soldStock.id });
            await db('pnl_records').insert({
                position_id: soldStock.id,
                pnl_amount: calledAway.realized_pnl,
                pnl_type: 'realized',
                record_date: closeDate,
                description: `Shares called away at $${position.strike_price} by call #${id}`,
                created_by: req.user.id,
            });
            await logAudit({
                userId: req.user.id,
                action: 'position_called_away',
                entityType: 'position',
                entityId: soldStock.id,
                oldValues: { position_id: cover.id, shares: cover.shares },
                newValues: { call_id: parseInt(id, 10), shares_sold: calledAway.shares, price: parseFloat(position.strike_price), realized_pnl: calledAway.realized_pnl },
                ipAddress: req.ip,
            });
            await notifyAllInvestors('position_resolved', `Called Away: ${baseTicker(position.ticker)} (${calledAway.shares} shares at $${position.strike_price})`,
                `The covered call was exercised and ${calledAway.shares} shares were sold at $${position.strike_price}. Realized P&L on the shares: $${calledAway.realized_pnl.toFixed(2)}.`,
                { position_id: soldStock.id, call_id: parseInt(id, 10) });
        }
        let stockPosition = null;
        if (resolution === 'assigned' && position.position_type !== 'stock') {
            // Auto-create stock position from assignment
            const stockShares = position.contracts * 100;
            const stockCostBasis = parseFloat(position.strike_price);
            const originalPremium = parseFloat(position.premium_received);
            const stockCollateral = calculateStockCollateral(stockShares, stockCostBasis);
            const stockBreakEven = calculateStockBreakEven(stockCostBasis, originalPremium, stockShares);
            stockPosition = await insertAndFetch('positions', {
                ticker: position.ticker.replace(/\s+(PUT|CALL|P|C)$/i, '').trim(), // the shares, not the option
                position_type: 'stock',
                strike_price: stockCostBasis,
                premium_received: 0,
                contracts: 0,
                shares: stockShares,
                cost_basis: stockCostBasis,
                expiration_date: null,
                open_date: closeDate,
                collateral: stockCollateral,
                break_even: stockBreakEven,
                max_profit: 0,
                status: 'OPEN',
                created_by: req.user.id,
                assigned_from_id: parseInt(id, 10),
            });
            // Link option to stock
            await db('positions')
                .where({ id })
                .update({ assigned_to_id: stockPosition.id });
            await notifyAllInvestors('position_opened', `Assignment: ${position.ticker} Stock (${stockShares} shares)`, `Option assigned. Stock position created at $${stockCostBasis.toFixed(2)} cost basis.`, { position_id: stockPosition.id, assigned_from: parseInt(id, 10) });
        }
        res.json({ position: updated, stock_position: stockPosition, called_away: soldStock });
    }
    catch (error) {
        next(error);
    }
});
// POST /:id/roll — Roll position (admin only)
router.post('/:id/roll', authenticate, requireAdmin, validate(rollPositionSchema), async (req, res, next) => {
    try {
        const { id } = req.params;
        const { ticker, close_premium, strike_price, premium_received, contracts: newContracts, expiration_date, notes, commission = 0, platform_fee = 0 } = req.body;
        const oldPosition = await db('positions').where({ id }).first();
        if (!oldPosition) {
            throw new AppError('Position not found', 404);
        }
        if (oldPosition.position_type === 'stock') {
            throw new AppError('Stock positions cannot be rolled', 400);
        }
        if (oldPosition.status === 'RESOLVED') {
            throw new AppError('Position is already resolved', 400);
        }
        const contracts = newContracts ?? oldPosition.contracts;
        const isCall = oldPosition.option_type === 'call';
        // A rolled call stays covered by the same shares (checked again, in case the contract count grew)
        const cover = isCall ? await findCoverStock(ticker || oldPosition.ticker, contracts, oldPosition.covers_position_id, oldPosition.id) : null;
        const collateral = isCall ? 0 : calculateCollateral(strike_price, contracts);
        const break_even = isCall
            ? calculateCallBreakEven(strike_price, premium_received, contracts, commission, platform_fee)
            : calculateBreakEven(strike_price, premium_received, contracts, commission, platform_fee);
        const max_profit = calculateMaxProfit(premium_received, commission, platform_fee);
        // Create new position
        const newPosition = await insertAndFetch('positions', {
            ticker: (ticker || oldPosition.ticker).toUpperCase(),
            option_type: oldPosition.option_type || 'put',
            covers_position_id: cover?.id ?? null,
            strike_price,
            premium_received,
            commission,
            platform_fee,
            contracts,
            expiration_date,
            open_date: new Date().toISOString().split('T')[0],
            collateral,
            break_even,
            max_profit,
            status: 'OPEN',
            rolled_from_id: parseInt(id, 10),
            notes: notes || null,
            created_by: req.user.id,
        });
        // Resolve old position — buying it back realizes its P&L (gross, like /resolve; fees are netted on read)
        const closeDate = new Date().toISOString().split('T')[0];
        const realized_pnl = Math.round((parseFloat(oldPosition.premium_received) - close_premium * oldPosition.contracts * 100) * 100) / 100;
        await db('positions')
            .where({ id })
            .update({
            status: 'RESOLVED',
            resolution_type: 'rolled',
            close_premium,
            close_date: closeDate,
            realized_pnl,
            rolled_to_id: newPosition.id,
        });
        await db('pnl_records').insert({
            position_id: parseInt(id, 10),
            pnl_amount: realized_pnl,
            pnl_type: 'realized',
            record_date: closeDate,
            description: `Position rolled to #${newPosition.id}`,
            created_by: req.user.id,
        });
        await logAudit({
            userId: req.user.id,
            action: 'position_rolled',
            entityType: 'position',
            entityId: parseInt(id, 10),
            oldValues: { position_id: parseInt(id, 10) },
            newValues: { new_position_id: newPosition.id, close_premium, realized_pnl, strike_price, premium_received, expiration_date },
            ipAddress: req.ip,
        });
        await notifyAllInvestors('position_rolled', `Position Rolled: ${oldPosition.ticker}`,
            `Position #${id} rolled to #${newPosition.id}. Realized P&L: $${realized_pnl.toFixed(2)}.`,
            { position_id: parseInt(id, 10), new_position_id: newPosition.id });
        res.status(201).json({
            message: 'Position rolled successfully',
            old_position_id: parseInt(id, 10),
            realized_pnl,
            new_position: newPosition,
        });
    }
    catch (error) {
        next(error);
    }
});
export default router;
