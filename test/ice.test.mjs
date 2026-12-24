import assert from 'node:assert/strict';
import { parseStunUrls, createIceServers } from '../dist/index.mjs';

const invalid = [
  undefined, null, 0, false, {}, [], '', ' ', '0', 'FALSE', 'off', 'None',
  'turn:example.org', 'turns:example.org', 'http://example.org', 'stun://example.org',
  'stun:', 'stun:bad name', 'stun:host/path', 'stun:host?x', 'stun:user@host',
  'stun:-host', 'stun:host-', 'stun:one..two', 'stun:.', 'stun:a_b',
  'stun:host:0', 'stun:host:-1', 'stun:host:65536', 'stun:host:',
  'stun:999.0.0.1', 'stun:127.1', 'stun:[:::]', 'stun:::1', 'stun:[::1'
];
for (const item of invalid) {
  assert.deepEqual(parseStunUrls(item), [], String(item));
  assert.deepEqual(createIceServers(item), []);
}
const valid = ['stun:one.example:3478', 'stuns:[::1]:3478', 'STUN:192.0.2.1', 'stun:localhost', 'stuns:[2001:db8::1]'];
for (const item of valid) {
  assert.deepEqual(createIceServers(' ' + item + ' '), [{ urls: item }]);
}
assert.deepEqual(parseStunUrls([null, ...valid, 'turn:invalid', false]), valid);
assert.deepEqual(createIceServers('off, ' + valid.join(', ') + ', turns:invalid,'), [{ urls: valid }]);
assert.deepEqual(createIceServers(['stun:a, stun:b', 'none']), [{ urls: ['stun:a', 'stun:b'] }]);
console.log('ICE: invalid inputs, mixed lists, domains, IPv4, IPv6 and output shapes passed');
