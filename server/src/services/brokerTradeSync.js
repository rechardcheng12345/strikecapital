import { db } from '../config/database.js';
import { env } from '../config/env.js';
import { getTradeExecutions } from './moomooService.js';
import { groupBrokerFills, matchesBrokerSecurity, closingValues, roundMoney, parseBrokerSecurity, pairAssignments } from './brokerTradePolicy.js';
import { calculateCollateral, calculateBreakEven, calculateMaxProfit, calculateStockCollateral, calculateCallBreakEven, calculateStockBreakEven, uncoveredShares } from './pnlEngine.js';
import { notifyAllInvestors } from './notificationEngine.js';

function newYorkDate() {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

async function fetchExecutions(beginDate) {
    if (!env.scannerProxyUrl) return getTradeExecutions(beginDate);
    if (!env.scannerProxySecret) throw new Error('Set SCANNER_PROXY_SECRET to sync broker trades');
    const response = await fetch(`${env.scannerProxyUrl.replace(/\/$/, '')}/trade-executions`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-proxy-secret': env.scannerProxySecret },
        body: JSON.stringify({ beginDate }), signal: AbortSignal.timeout(90000),
    });
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        throw new Error(body.error || `Broker execution endpoint returned ${response.status}; update the scanner proxy`);
    }
    const feed = await response.json();
    if (env.moomooAccountId && feed.accountId !== env.moomooAccountId) throw new Error('Proxy account does not match MOOMOO_ACCOUNT_ID on the platform');
    return feed;
}

// Dependency injection lets integration tests use an isolated database and synthetic fills.
export async function syncBrokerTrades(userId, { database = db, fetchTrades = fetchExecutions, notify = notifyAllInvestors, startDate = process.env.MOOMOO_SYNC_START_DATE } = {}) {
    const result = { added: 0, closed: 0, matched: 0, warnings: [] };
    try {
        let state = await database('broker_sync_state').where({ id: 'moomoo' }).first();
        if (!state) throw new Error('Apply the broker trade sync database migration');
        const beginDate = state.start_date || startDate || newYorkDate();
        const feed = await fetchTrades(beginDate);
        if (!/^\d+$/.test(feed?.accountId || '') || !Array.isArray(feed.fills) || !Array.isArray(feed.holdings)) throw new Error('Invalid broker execution response');
        if (state.account_id && state.account_id !== feed.accountId) throw new Error('Broker account changed; review sync configuration before importing');
        const events = [];
        await database.transaction(async trx => {
            state = await trx('broker_sync_state').where({ id: 'moomoo' }).forUpdate().first();
            if ((state.account_id && state.account_id !== feed.accountId) || (state.start_date && state.start_date !== beginDate)) throw new Error('Sync configuration changed; refresh again');
            const consumed = new Set((await trx('broker_synced_fills').where({ account_id: feed.accountId }).select('fill_id')).map(r => r.fill_id));
            const { groups, warnings } = groupBrokerFills(feed.fills.filter(f => String(f.time).slice(0, 10) >= beginDate), consumed);
            result.warnings.push(...warnings);
            let positions = await trx('positions').where({ status: 'OPEN' }).forUpdate();
            const assignments = pairAssignments(groups);
            const assignmentShares = new Map([...assignments].map(([put, stock]) => [stock, groups.indexOf(put)]));
            const claim = (fills, positionId, act) => trx('broker_synced_fills').insert(fills.map(f => ({ account_id: feed.accountId, fill_id: String(f.fillId), position_id: positionId, action: act })));
            for (const [index, group] of groups.entries()) {
                if (assignmentShares.has(group)) continue; // booked with its put below
                const candidates = positions.filter(p => p.status === 'OPEN' && matchesBrokerSecurity(p, group.security));
                const shares = assignments.get(group);
                if (shares) {
                    const date = group.firstTime.slice(0, 10);
                    const put = candidates.length === 1 && Number(candidates[0].contracts) === group.qty ? candidates[0] : null;
                    if (put) {
                        // Same bookings as resolving the put as "Assigned" by hand: the put keeps its premium as
                        // realized P&L and the shares open at the strike, break-even lowered by that premium.
                        const premium = Number(put.premium_received);
                        const closed = { status: 'RESOLVED', resolution_type: 'assigned', close_premium: null, close_date: date, realized_pnl: roundMoney(premium) };
                        await trx('positions').where({ id: put.id }).update(closed);
                        await trx('pnl_records').insert({ position_id: put.id, pnl_amount: closed.realized_pnl, pnl_type: 'realized', record_date: date, description: 'Broker sync: assigned', created_by: userId });
                        const strike = group.security.strike_price;
                        const stockFields = {
                            ticker: group.security.ticker, position_type: 'stock', strike_price: strike, premium_received: 0, contracts: 0,
                            shares: shares.qty, cost_basis: strike, expiration_date: null, open_date: date, status: 'OPEN',
                            collateral: calculateStockCollateral(shares.qty, strike), break_even: calculateStockBreakEven(strike, premium, shares.qty), max_profit: 0,
                            commission: 0, platform_fee: 0, assigned_from_id: put.id, created_by: userId,
                            notes: `Assigned from put #${put.id} (imported from Moomoo executions).`,
                        };
                        const [stockId] = await trx('positions').insert(stockFields);
                        await trx('positions').where({ id: put.id }).update({ assigned_to_id: stockId });
                        Object.assign(put, closed, { assigned_to_id: stockId });
                        const stock = { ...stockFields, id: stockId };
                        positions.push(stock);
                        await claim(group.fills, put.id, 'closed');
                        await claim(shares.fills, stockId, 'opened');
                        await trx('audit_logs').insert({ user_id: userId, action: 'broker_position_assigned', entity_type: 'position', entity_id: put.id, new_values: JSON.stringify({ account_id: feed.accountId, fill_ids: [...group.fills, ...shares.fills].map(f => f.fillId), stock_position_id: stockId }) });
                        result.closed++; result.added++;
                        events.push({ type: 'position_resolved', position: put, message: `Put assigned through broker sync. Realized P&L: $${closed.realized_pnl.toFixed(2)} before fees.` });
                        events.push({ type: 'position_opened', position: stock, message: `Assignment: ${shares.qty} shares at $${strike.toFixed(2)} from put #${put.id}.` });
                        continue;
                    }
                    if (!candidates.length) {
                        // Resolved as Assigned by hand already: claim both legs against it and its share position.
                        const claimed = new Set((await trx('broker_synced_fills').where({ action: 'closed' }).select('position_id')).map(r => r.position_id));
                        const resolved = (await trx('positions').where({ status: 'RESOLVED', resolution_type: 'assigned', position_type: 'option' }).whereNotNull('assigned_to_id'))
                            .filter(p => matchesBrokerSecurity(p, group.security) && !claimed.has(p.id));
                        if (resolved.length === 1 && !await trx('broker_synced_fills').where({ position_id: resolved[0].assigned_to_id, action: 'opened' }).first()) {
                            await claim(group.fills, resolved[0].id, 'closed');
                            await claim(shares.fills, resolved[0].assigned_to_id, 'opened');
                            result.matched++;
                            continue;
                        }
                    }
                    result.warnings.push(`${group.security.ticker}: put looks assigned; resolve it as Assigned (create stock position)`);
                    continue;
                }
                let position;
                let action;
                const brokerHoldings = feed.holdings.filter(h => {
                    const security = parseBrokerSecurity(h.code);
                    return security && matchesBrokerSecurity(security, group.security);
                });
                const brokerQuantity = brokerHoldings.reduce((sum, h) => sum + Math.abs(Number(h.qty)), 0);
                if (group.opening) {
                    const quantityOf = p => Number(p.position_type === 'stock' ? p.shares : p.contracts);
                    let manual = null;
                    if (candidates.length) {
                        const same = candidates.filter(p => {
                            const qty = quantityOf(p);
                            const value = p.position_type === 'stock' ? Number(p.cost_basis) * qty : Number(p.premium_received) / 100;
                            const date = p.open_date instanceof Date ? p.open_date.toISOString().slice(0, 10) : String(p.open_date).slice(0, 10);
                            return qty === group.qty && Math.abs(value - group.value) < 0.01 && date === group.firstTime.slice(0, 10);
                        });
                        // Claim a manually entered trade once, never reuse it for another order.
                        if (same.length === 1 && !await trx('broker_synced_fills').where({ position_id: same[0].id, action: 'opened' }).first()) manual = same[0];
                    }
                    if (manual) {
                        position = manual; action = 'opened'; result.matched++;
                    } else {
                        // A new lot is imported only when the broker holds exactly what the platform has open plus
                        // every opening order still to import for this contract (an add-on to an existing position,
                        // or several orders at once). A manual entry with a typo fails this and is never duplicated.
                        const platformQuantity = candidates.reduce((sum, p) => sum + quantityOf(p), 0);
                        const pendingQuantity = groups.slice(index).filter(g => g.opening && matchesBrokerSecurity(g.security, group.security) && !(assignmentShares.get(g) < index)).reduce((sum, g) => sum + g.qty, 0);
                        const expectedSide = group.security.position_type === 'stock' ? 0 : 1;
                        if (brokerQuantity !== platformQuantity + pendingQuantity || brokerHoldings.some(h => h.side !== expectedSide)) {
                            result.warnings.push(candidates.length
                                ? `${group.security.ticker}: opening trade overlaps an existing position (platform ${platformQuantity} + new ${pendingQuantity} ≠ broker ${brokerQuantity}); review manually`
                                : `${group.security.ticker}: opening fills do not match current broker holdings; review manually`);
                            continue;
                        }
                        const stock = group.security.position_type === 'stock';
                        const isCall = group.security.option_type === 'call';
                        let coverId = null;
                        if (isCall) {
                            // A call is only imported as covered when the fund holds enough shares not already written against
                            for (const st of positions.filter(p => p.position_type === 'stock' && matchesBrokerSecurity(p, { ticker: group.security.ticker, position_type: 'stock' }))) {
                                const calls = await trx('positions').where({ covers_position_id: st.id, option_type: 'call' }).whereIn('status', ['OPEN', 'MONITORING']);
                                if (uncoveredShares(st.shares, calls) >= group.qty * 100) { coverId = st.id; break; }
                            }
                            if (!coverId) {
                                result.warnings.push(`${group.security.ticker}: call written without enough uncovered shares on the platform; add the share position, then refresh`);
                                continue;
                            }
                        }
                        const price = group.value / group.qty;
                        const premium = stock ? 0 : roundMoney(group.value * 100);
                        const fields = {
                            ...group.security, strike_price: stock ? roundMoney(price) : group.security.strike_price,
                            premium_received: premium, contracts: stock ? 0 : group.qty,
                            shares: stock ? group.qty : null, cost_basis: stock ? roundMoney(price) : null,
                            expiration_date: stock ? null : group.security.expiration_date,
                            open_date: group.firstTime.slice(0, 10), status: 'OPEN', created_by: userId,
                            commission: 0, platform_fee: 0,
                            covers_position_id: coverId,
                            collateral: stock ? calculateStockCollateral(group.qty, price) : isCall ? 0 : calculateCollateral(group.security.strike_price, group.qty),
                            break_even: stock ? roundMoney(price) : isCall ? calculateCallBreakEven(group.security.strike_price, premium, group.qty) : calculateBreakEven(group.security.strike_price, premium, group.qty),
                            max_profit: stock ? 0 : calculateMaxProfit(premium),
                            notes: 'Imported from Moomoo executions. Broker fees are not supplied by the execution API; enter fees manually.',
                        };
                        const [id] = await trx('positions').insert(fields);
                        position = { ...fields, id }; positions.push(position); action = 'opened'; result.added++;
                        events.push({ type: 'position_opened', position, message: `${group.qty} ${stock ? 'share(s)' : 'contract(s)'} opened at $${price.toFixed(3)} through broker sync.` });
                    }
                } else {
                    // Already closed by hand (e.g. resolved as Assigned, or one of several lots resolved when it was
                    // bought back): the platform's open quantity already equals what the broker still holds plus any
                    // later openings to import. Claim the fills once against that lot, change nothing.
                    const quantityOf = p => Number(p.position_type === 'stock' ? p.shares : p.contracts);
                    const openQuantity = candidates.reduce((sum, p) => sum + quantityOf(p), 0);
                    const laterOpenings = groups.slice(index + 1).filter(g => g.opening && matchesBrokerSecurity(g.security, group.security)).reduce((sum, g) => sum + g.qty, 0);
                    if (!candidates.length || brokerQuantity === openQuantity + laterOpenings) {
                        const fillDate = group.firstTime.slice(0, 10);
                        const claimed = new Set((await trx('broker_synced_fills').where({ action: 'closed' }).select('position_id')).map(r => r.position_id));
                        let resolved = (await trx('positions').where({ status: 'RESOLVED', position_type: group.security.position_type }).whereNotNull('close_date'))
                            .filter(p => matchesBrokerSecurity(p, group.security) && !claimed.has(p.id));
                        if (candidates.length) {
                            // Lots stay open beside it, so only a lot of this exact size, opened before the fill, qualifies.
                            const dateOf = d => d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10);
                            resolved = resolved.filter(p => quantityOf(p) === group.qty && dateOf(p.open_date) <= fillDate);
                            if (resolved.length > 1) resolved = resolved.filter(p => dateOf(p.close_date) === fillDate);
                        }
                        if (resolved.length === 1) {
                            await trx('broker_synced_fills').insert(group.fills.map(f => ({ account_id: feed.accountId, fill_id: String(f.fillId), position_id: resolved[0].id, action: 'closed' })));
                            result.matched++;
                            continue;
                        }
                    }
                    if (candidates.length !== 1) {
                        result.warnings.push(`${group.security.ticker}: closing trade has ${candidates.length} matching open positions; review manually`);
                        continue;
                    }
                    position = candidates[0];
                    // An option closed at $0 is the exercise leg, not a buyback: booking it would count the whole premium as profit.
                    if (position.position_type === 'option' && group.value === 0) {
                        result.warnings.push(position.option_type === 'call'
                            ? `${group.security.ticker}: covered call looks exercised; resolve it as Called away`
                            : `${group.security.ticker}: put looks assigned; resolve it as Assigned (create stock position)`);
                        continue;
                    }
                    const openDate = position.open_date instanceof Date ? position.open_date.toISOString().slice(0, 10) : String(position.open_date).slice(0, 10);
                    const values = closingValues(position, group);
                    if (!values || brokerQuantity !== 0 || group.firstTime.slice(0, 10) < openDate) {
                        result.warnings.push(`${group.security.ticker}: partial or mismatched close requires review; position kept open`);
                        continue;
                    }
                    await trx('positions').where({ id: position.id }).update(values);
                    await trx('pnl_records').insert({ position_id: position.id, pnl_amount: values.realized_pnl, pnl_type: 'realized', record_date: values.close_date, description: `Broker sync: ${values.resolution_type}`, created_by: userId });
                    Object.assign(position, values); action = 'closed'; result.closed++;
                    events.push({ type: 'position_resolved', position, message: `Closed through broker sync. Realized P&L: $${values.realized_pnl.toFixed(2)} before fees.` });
                }
                await trx('broker_synced_fills').insert(group.fills.map(f => ({ account_id: feed.accountId, fill_id: String(f.fillId), position_id: position.id, action })));
                await trx('audit_logs').insert({ user_id: userId, action: `broker_position_${action}`, entity_type: 'position', entity_id: position.id, new_values: JSON.stringify({ account_id: feed.accountId, fill_ids: group.fills.map(f => f.fillId), position }) });
            }
            await trx('broker_sync_state').where({ id: 'moomoo' }).update({ account_id: feed.accountId, start_date: beginDate });
        });
        for (const event of events) await notify(event.type, `${event.type === 'position_opened' ? 'New Position' : 'Position Closed'}: ${event.position.ticker}`, event.message, { position_id: event.position.id });
        return result;
    } catch (error) {
        return { added: 0, closed: 0, matched: 0, warnings: [], error: error.message };
    }
}
