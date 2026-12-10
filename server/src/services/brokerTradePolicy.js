export const roundMoney = value => Math.round((value + Number.EPSILON) * 100) / 100;

export function parseBrokerSecurity(code) {
    const symbol = String(code || '').replace(/^US\./, '').toUpperCase();
    const option = symbol.match(/^([A-Z]+)(\d{6})([PC])(\d+)$/);
    if (option) {
        const expiry = `20${option[2].slice(0, 2)}-${option[2].slice(2, 4)}-${option[2].slice(4, 6)}`;
        const date = new Date(`${expiry}T12:00:00Z`);
        if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== expiry) return null;
        return { ticker: option[1], position_type: 'option', option_type: option[3] === 'C' ? 'call' : 'put', strike_price: Number(option[4]) / 1000, expiration_date: expiry };
    }
    if (/^[A-Z][A-Z.]{0,19}$/.test(symbol)) return { ticker: symbol, position_type: 'stock' };
    return null;
}

export function groupBrokerFills(fills, consumed = new Set()) {
    const groups = new Map();
    const seen = new Set();
    const warnings = [];
    for (const fill of fills) {
        const id = String(fill.fillId || '');
        if (fill.status !== 0) throw new Error(`Broker execution ${id} was corrected or cancelled; review manually before syncing`);
        if (!id || consumed.has(id) || seen.has(id)) continue;
        seen.add(id);
        const security = parseBrokerSecurity(fill.code);
        if (!security || ![1, 2, 3, 4].includes(fill.side) || !Number.isInteger(fill.qty) || fill.qty <= 0 || !Number.isFinite(fill.price) || fill.price < 0 || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(fill.time || '')) {
            warnings.push(`Unsupported execution ${fill.code || id}; review manually`);
            continue;
        }
        const buy = [1, 4].includes(fill.side);
        const opening = security.position_type === 'stock' ? buy : !buy;
        if (security.position_type === 'stock' && [3, 4].includes(fill.side)) {
            warnings.push(`Short stock execution ${fill.code} requires manual review`);
            continue;
        }
        const key = `${fill.code}:${opening ? 'open' : 'close'}:${opening ? fill.orderId : ''}`;
        if (!groups.has(key)) groups.set(key, { security, opening, qty: 0, value: 0, fills: [], firstTime: fill.time, lastTime: fill.time });
        const group = groups.get(key);
        group.qty += fill.qty;
        group.value += fill.qty * fill.price;
        group.fills.push(fill);
        if (fill.time < group.firstTime) group.firstTime = fill.time;
        if (fill.time > group.lastTime) group.lastTime = fill.time;
    }
    return { groups: [...groups.values()].sort((a, b) => a.firstTime.localeCompare(b.firstTime)), warnings };
}

// An assigned put arrives as two legs at the same moment: the put closed at $0 and 100 shares per
// contract bought at the strike. Pair them so the shares are never imported as an ordinary buy.
export function pairAssignments(groups) {
    const pairs = new Map();
    const used = new Set();
    for (const put of groups) {
        if (put.opening || put.security.position_type !== 'option' || put.security.option_type !== 'put' || put.value !== 0) continue;
        const stock = groups.find(g => !used.has(g) && g.opening && g.security.position_type === 'stock' && g.security.ticker === put.security.ticker
            && g.qty === put.qty * 100 && Math.abs(g.value / g.qty - put.security.strike_price) < 0.005
            && Math.abs(Date.parse(g.firstTime.replace(' ', 'T')) - Date.parse(put.firstTime.replace(' ', 'T'))) <= 120000);
        if (stock) { pairs.set(put, stock); used.add(stock); }
    }
    return pairs;
}

export function matchesBrokerSecurity(position, security) {
    const ticker = position.ticker.replace(/\s+(PUT|CALL|P|C)$/i, '').toUpperCase();
    if (ticker !== security.ticker || position.position_type !== security.position_type) return false;
    if (security.position_type === 'stock') return true;
    if ((position.option_type || 'put') !== (security.option_type || 'put')) return false;
    const expiry = position.expiration_date instanceof Date ? position.expiration_date.toISOString().slice(0, 10) : String(position.expiration_date).slice(0, 10);
    return Number(position.strike_price) === security.strike_price && expiry === security.expiration_date;
}

export function closingValues(position, group) {
    const quantity = Number(position.position_type === 'stock' ? position.shares : position.contracts);
    if (quantity !== group.qty) return null;
    const closePrice = group.value / group.qty;
    const pnl = position.position_type === 'stock'
        ? group.value - Number(position.cost_basis) * quantity
        : Number(position.premium_received) - group.value * 100;
    return { status: 'RESOLVED', resolution_type: position.position_type === 'stock' ? 'sold' : 'bought_to_close', close_premium: roundMoney(closePrice), close_date: group.lastTime.slice(0, 10), realized_pnl: roundMoney(pnl) };
}
