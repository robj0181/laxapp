// Run: node --test tests/stage2.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encryptJson, decryptJson, newKeyText, packJson, unpackJson, shortUuid, longUuid, randomId, b64urlEncode, b64urlDecode,
} from '../js/crypto.js';
import { buildContext, buildPayload, gameExpiry, roomExpiry, gameTag } from '../js/share.js';
import { qrMatrix } from '../js/qr.js';

test('encrypt and decrypt with a per-game key', async () => {
  const key = newKeyText();
  assert.equal(key.length, 43);
  const ev = { id: 'e1', kind: 'sub', playerIn: 'player-marker-123', gameClock: 611.4 };
  const text = await encryptJson(key, ev);
  assert.ok(!text.includes('player-marker') && !text.includes('playerIn'), 'ciphertext hides the content');
  assert.deepEqual(await decryptJson(key, text), ev);
  await assert.rejects(() => decryptJson(newKeyText(), text), 'another key cannot read it');
  const [iv, ct] = text.split('.');
  const tampered = `${iv}.${ct.slice(0, -2)}${ct.slice(-2) === 'AA' ? 'AB' : 'AA'}`;
  await assert.rejects(() => decryptJson(key, tampered), 'changed data is refused');
});

test('two encryptions of the same event differ (fresh IV)', async () => {
  const key = newKeyText();
  assert.notEqual(await encryptJson(key, { a: 1 }), await encryptJson(key, { a: 1 }));
});

test('base64url and uuid shortening round-trip', () => {
  const b = Uint8Array.from({ length: 300 }, (_, i) => (i * 37) % 256);
  assert.deepEqual(b64urlDecode(b64urlEncode(b)), b);
  const id = '3f2a9c1e-0b7d-4e21-9a55-c0ffee123456';
  assert.equal(shortUuid(id).length, 22);
  assert.equal(longUuid(shortUuid(id)), id);
  assert.equal(longUuid(shortUuid('not-a-uuid')), 'not-a-uuid');
  assert.equal(randomId().length, 22);
});

test('packed payload round-trips and is compressed', async () => {
  const payload = { roster: Array.from({ length: 13 }, (_, i) => [shortUuid(crypto.randomUUID()), String(i + 1), `Player${i}`]), coaches: ['Rob', 'Kelly'], team: 'Northport' };
  const packed = await packJson(payload);
  assert.deepEqual(await unpackJson(packed), payload);
  assert.ok(packed.length < JSON.stringify(payload).length * 1.34, 'not larger than plain base64');
});

const P = (id, first, last, nick, jersey) => ({ id, firstName: first, lastName: last, nickname: nick, jersey, defaultSixesPos: 'A', defaultFieldPos: 'M' });
const data = {
  tournament: { id: 'T1', name: 'Memorial Day Classic', format: 'sixes', formatSettings: { periods: 2, periodLengthSec: 1020, playersOnField: 6, restartLabel: 'Faceoff' }, tournamentAvailability: { p3: true }, gameIds: ['G1', 'G2'], endDate: '2026-05-25' },
  games: [{ id: 'G1', opponent: 'Huntington Hawks', periodLengthSec: 1020, status: 'final', startTime: '2026-05-23T09:00' }, { id: 'G2', opponent: 'Cold Spring', periodLengthSec: 1020, status: 'live', coachRoles: { c1: ['Stats', 'Clock'] } }],
  players: [P('p1', 'Johnny', 'Smithers', '', '12'), P('p2', 'Avery', 'Jonesworth', 'Ace', '7'), P('p3', 'Quinn', 'Zabriskie', '', '3')],
  entries: [{ id: 'G2:p1', gameId: 'G2', playerId: 'p1', available: true, positions: { 1: 'D' } }, { id: 'G1:p2', gameId: 'G1', playerId: 'p2', available: false }],
  lineups: { 'G2:1': { id: 'G2:1', gameId: 'G2', period: 1, goalieId: 'p2', formation: '3-2', slots: { LA: 'p1' } }, 'G1:1': { id: 'G1:1', gameId: 'G1', period: 1, slots: {} } },
  team: { name: 'Northport', primary: '#1b2a4a', accent: '#f2b705', coaches: [{ id: 'c1', name: 'Coach Rob', defaultRoles: ['Subs'] }, { id: 'c2', name: 'Kelly', defaultRoles: ['Viewer'] }], defaults: { flags: { behindPct: 80 }, rotation: { amberSec: 180, redSec: 360 }, keyPlays: ['gb'], customPlays: [{ id: 'c1', label: 'Hustle' }] } },
};
const owed = { before: { G2: { p1: 45 } }, after: { G2: {} } };

test('the uploaded context holds ids only: no names of any kind', () => {
  const ctx = buildContext(data, owed);
  const text = JSON.stringify(ctx);
  for (const name of ['Johnny', 'Smithers', 'Avery', 'Jonesworth', 'Ace', 'Quinn', 'Zabriskie', 'Coach Rob', 'Kelly', 'Northport', 'Memorial', 'Huntington', 'Cold Spring']) {
    assert.ok(!text.includes(name), `context must not contain "${name}"`);
  }
  assert.ok(!/"jersey"/.test(text), 'no jersey numbers either');
  assert.equal(ctx.v, 2);
  assert.deepEqual(ctx.games.map((g) => g.id), ['G1', 'G2'], 'every game of the season/tournament');
  const g2 = ctx.games[1];
  assert.equal(g2.index, 1);
  assert.deepEqual(g2.entries.map((e) => e.id), ['G2:p1'], 'each game carries its own roster entries');
  assert.deepEqual(g2.lineups.map((l) => l.id), ['G2:1']);
  assert.deepEqual(g2.owedBefore, { p1: 45 });
  assert.deepEqual(ctx.tournamentAvailability, { p3: true });
  assert.deepEqual(g2.roles, { c1: ['Stats', 'Clock'], c2: ['Viewer'] }, 'per-game roles, else each coach’s defaults');
  assert.deepEqual(buildContext(data, owed, { skip: ['G1'] }).games.map((g) => g.id), ['G2'], 'removed games are left out');
});

test('the QR payload carries the names (and only short ones)', () => {
  const pl = buildPayload(data);
  assert.deepEqual(pl.roster.map((r) => r[2]), ['Johnny', 'Ace', 'Quinn'], 'nickname, else first name');
  assert.ok(!JSON.stringify(pl).includes('Smithers'), 'no last names');
  assert.deepEqual(pl.opponents, { [gameTag('G1')]: 'Huntington Hawks', [gameTag('G2')]: 'Cold Spring' });
  assert.deepEqual(pl.coaches.map((c) => c[1]), ['Coach Rob', 'Kelly']);
});

test('each game’s cloud copy expires 7 days after the game; the room after the last game', () => {
  const day = 86400000;
  const ended = new Date(2026, 4, 23, 11).getTime();
  assert.equal(gameExpiry({ status: 'final' }, [{ wallTime: ended - 5000 }, { wallTime: ended }]), ended + 7 * day);
  assert.equal(gameExpiry({ status: 'live' }, [{ wallTime: ended }]), null, 'not until the game is over');
  const now = new Date(2026, 4, 20, 12).getTime();
  const r = roomExpiry([{ id: 'a', status: 'planned', startTime: '2026-05-30T10:00' }], {}, now);
  assert.equal(new Date(r).getDate(), 6, 'a planned game keeps the room until 7 days after its date (June 6)');
  assert.ok(roomExpiry([{ id: 'a', status: 'planned', startTime: '2027-05-30T10:00' }], {}, now) < now + 60 * day, 'never beyond the rules’ limit');
  assert.equal(roomExpiry([], {}, now), now + 7 * day);
});

test('a realistic join link fits a comfortably scannable QR code', async () => {
  const roster = Array.from({ length: 14 }, (_, i) => [shortUuid(crypto.randomUUID()), String(10 + i), `Nickname${i}`]);
  const packed = await packJson({ v: 1, team: 'Northport Tigers', colors: ['#1b2a4a', '#f2b705'], tournament: 'Memorial Day Classic', opponent: 'Huntington', coaches: ['Rob', 'Kelly', 'Mike'], roster });
  const url = `https://robj0181.github.io/laxapp/#/join/${randomId()}/${newKeyText()}/${packed}`;
  const m = qrMatrix(url, { ecl: 'L' });
  assert.ok(m.version <= 20, `version ${m.version} for ${url.length} characters`);
});
