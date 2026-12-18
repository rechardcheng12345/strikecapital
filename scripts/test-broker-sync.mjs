// Local MySQL integration verification. All test data is rolled back.
process.env.NODE_ENV = 'staging';
const { env } = await import('../server/src/config/env.js');
if (!['localhost', '127.0.0.1'].includes(env.dbHost) || env.dbName !== 'strikecapital_staging') throw new Error('Integration checks require the local staging database');
const { db } = await import('../server/src/config/database.js');
const { syncBrokerTrades } = await import('../server/src/services/brokerTradeSync.js');
const { default: assert } = await import('node:assert/strict');
const rollback = new Error('rollback test data');
try {
    await db.transaction(async trx => {
        await trx('broker_synced_fills').del();
        await trx('broker_sync_state').where({ id: 'moomoo' }).update({ account_id: null, start_date: null });
        const user = await trx('users').where({ role: 'admin' }).first();
        const opening = { fillId: '9000000000000001', orderId: '9000000000000002', code: 'QZZSYN261016P100000', side: 2, qty: 2, price: 1.5, time: '2026-10-09 10:00:00', status: 0 };
        const feed = { accountId: '9000000000000000', fills: [opening], holdings: [{ code: opening.code, qty: 2, side: 1 }] };
        const events = [];
        const options = { database: trx, startDate: '2026-10-09', fetchTrades: async () => feed, notify: async (...event) => events.push(event) };
        let result = await syncBrokerTrades(user.id, options);
        assert.equal(result.error, undefined);
        assert.equal(result.added, 1);
        result = await syncBrokerTrades(user.id, options);
        assert.equal(result.added, 0);
        feed.fills.push({ ...opening, fillId: '9000000000000003', orderId: '9000000000000004', side: 1, qty: 1, price: 0.5, time: '2026-10-09 11:00:00' });
        feed.holdings[0].qty = 1;
        result = await syncBrokerTrades(user.id, options);
        assert.equal(result.closed, 0);
        assert.ok(result.warnings.length);
        feed.fills.push({ ...feed.fills[1], fillId: '9000000000000005', price: 0.7, time: '2026-10-09 12:00:00' });
        feed.holdings = [];
        result = await syncBrokerTrades(user.id, options);
        assert.equal(result.closed, 1);
        const position = await trx('positions').where({ ticker: 'QZZSYN' }).first();
        assert.equal(Number(position.realized_pnl), 180);
        assert.equal(Number(position.close_premium), 0.6);
        assert.equal(await trx('pnl_records').where({ position_id: position.id }).count('* as n').then(r => Number(r[0].n)), 1);
        result = await syncBrokerTrades(user.id, options);
        assert.equal(result.closed, 0);
        assert.equal(events.length, 2);
        // Assignment: the broker closes the put leg at $0. Open → never booked as a buyback.
        const assignedOpen = { fillId: '9000000000000011', orderId: '9000000000000012', code: 'QZZASG261106P95000', side: 2, qty: 1, price: 3.75, time: '2026-10-10 10:00:00', status: 0 };
        feed.fills.push(assignedOpen);
        feed.holdings = [{ code: assignedOpen.code, qty: 1, side: 1 }];
        result = await syncBrokerTrades(user.id, options);
        assert.equal(result.added, 1);
        feed.fills.push({ ...assignedOpen, fillId: '9000000000000013', orderId: '9000000000000014', side: 1, price: 0, time: '2026-11-05 09:00:00' });
        feed.holdings = [];
        result = await syncBrokerTrades(user.id, options);
        assert.equal(result.closed, 0);
        assert.match(result.warnings.join(' '), /QZZASG: put looks assigned/);
        const assignedPut = await trx('positions').where({ ticker: 'QZZASG' }).first();
        assert.equal(assignedPut.status, 'OPEN');
        // Resolved by hand as Assigned → the $0 leg is claimed once, silently, and the position is left as entered.
        await trx('positions').where({ id: assignedPut.id }).update({ status: 'RESOLVED', resolution_type: 'assigned', close_date: '2026-11-05', realized_pnl: 375 });
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.matched, result.closed, result.warnings], [1, 0, []]);
        assert.equal((await trx('positions').where({ id: assignedPut.id }).first()).resolution_type, 'assigned');
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.matched, result.warnings], [0, []]);
        // Add-on: a second sell-to-open on a contract already open → imported as its own lot once the broker shows both.
        const lotOne = { fillId: '9000000000000021', orderId: '9000000000000022', code: 'QZZADD261231P30000', side: 2, qty: 1, price: 4.25, time: '2026-11-20 10:00:00', status: 0 };
        feed.fills.push(lotOne);
        feed.holdings = [{ code: lotOne.code, qty: 1, side: 1 }];
        result = await syncBrokerTrades(user.id, options);
        assert.equal(result.added, 1);
        const lotTwo = { ...lotOne, fillId: '9000000000000023', orderId: '9000000000000024', price: 3.65, time: '2026-11-30 10:00:00' };
        feed.fills.push(lotTwo);
        feed.holdings[0].qty = 1; // broker not yet showing the new lot → never guessed
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.added, result.warnings.length], [0, 1]);
        feed.holdings[0].qty = 2;
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.added, result.warnings], [1, []]);
        assert.deepEqual((await trx('positions').where({ ticker: 'QZZADD', status: 'OPEN' }).orderBy('id')).map(p => Number(p.premium_received)), [425, 365]);
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.added, result.warnings], [0, []]);
        // One of the two lots bought back, and resolved by hand → the buyback is claimed against it; the other lot stays open.
        const [addOne, addTwo] = await trx('positions').where({ ticker: 'QZZADD', status: 'OPEN' }).orderBy('id');
        feed.fills.push({ ...lotOne, fillId: '9000000000000025', orderId: '9000000000000026', side: 4, price: 0.53, time: '2026-12-18 11:54:28.988' });
        feed.holdings[0].qty = 1;
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.closed, result.matched, result.warnings.length], [0, 0, 1]); // not yet resolved → never guessed
        await trx('positions').where({ id: addOne.id }).update({ status: 'RESOLVED', resolution_type: 'bought_to_close', close_premium: 0.53, close_date: '2026-12-18', realized_pnl: 372 });
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.closed, result.matched, result.warnings], [0, 1, []]);
        assert.equal((await trx('positions').where({ id: addTwo.id }).first()).status, 'OPEN');
        assert.equal((await trx('broker_synced_fills').where({ fill_id: '9000000000000025' }).first()).position_id, addOne.id);
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.matched, result.warnings], [0, []]);
        // Two orders for a brand-new contract in one sync → both imported.
        const twinA = { fillId: '9000000000000031', orderId: '9000000000000032', code: 'QZZTWN261231P20000', side: 2, qty: 1, price: 1, time: '2026-11-30 11:00:00', status: 0 };
        feed.fills.push(twinA, { ...twinA, fillId: '9000000000000033', orderId: '9000000000000034', price: 1.1, time: '2026-11-30 11:05:00' });
        feed.holdings.push({ code: twinA.code, qty: 2, side: 1 });
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.added, result.warnings], [2, []]);
        // Early assignment: put closed at $0 + 100 shares at the strike → put resolved as assigned, shares linked to it.
        const asgPut = { fillId: '9000000000000041', orderId: '9000000000000042', code: 'QZZEAS261218P95000', side: 2, qty: 1, price: 40.86, time: '2026-11-09 10:00:00', status: 0 };
        feed.fills.push(asgPut);
        feed.holdings = [{ code: asgPut.code, qty: 1, side: 1 }];
        result = await syncBrokerTrades(user.id, options);
        assert.equal(result.added, 1);
        feed.fills.push({ ...asgPut, fillId: '9000000000000043', orderId: '9000000000000044', side: 4, price: 0, time: '2026-12-08 00:36:51.521' },
            { fillId: '9000000000000045', orderId: '9000000000000046', code: 'QZZEAS', side: 1, qty: 100, price: 95, time: '2026-12-08 00:36:51.749', status: 0 });
        feed.holdings = [{ code: 'QZZEAS', qty: 100, side: 0 }];
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.closed, result.added, result.warnings], [1, 1, []]);
        const easPut = await trx('positions').where({ ticker: 'QZZEAS', position_type: 'option' }).first();
        const easStock = await trx('positions').where({ ticker: 'QZZEAS', position_type: 'stock' }).first();
        assert.deepEqual([easPut.status, easPut.resolution_type, Number(easPut.realized_pnl), easPut.assigned_to_id], ['RESOLVED', 'assigned', 4086, easStock.id]);
        assert.deepEqual([easStock.shares, Number(easStock.cost_basis), Number(easStock.break_even), easStock.assigned_from_id], [100, 95, 54.14, easPut.id]);
        result = await syncBrokerTrades(user.id, options);
        assert.deepEqual([result.added, result.closed, result.warnings], [0, 0, []]);
        feed.holdings = [];
        const failure = await syncBrokerTrades(user.id, { ...options, fetchTrades: async () => { throw new Error('offline'); } });
        assert.equal(failure.error, 'offline');
        feed.accountId = '999';
        assert.match((await syncBrokerTrades(user.id, options)).error, /account changed/);
        console.log('Broker sync integration passed: import, deduplication, partial close deferral, weighted full close, P&L record, notifications, assignment leg (open and already resolved), offline, account isolation.');
        throw rollback;
    });
} catch (error) {
    if (error !== rollback) throw error;
} finally {
    await db.destroy();
}
