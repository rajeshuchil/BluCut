// Auth rule for /api/asset-library: browsers send no Origin header on
// same-origin GETs, so the read routes must pass on loopback + Sec-Fetch-Site
// alone, while the import POST still needs a matching Origin.
import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import { assetLibraryRequestAuthorized } from './asset-library.ts';

function req(method: string, headers: Record<string, string>, remoteAddress = '127.0.0.1'): IncomingMessage {
  return { method, headers: { host: 'localhost:5299', ...headers }, socket: { remoteAddress } } as unknown as IncomingMessage;
}

// Same-origin page fetch (what Chrome actually sends for GET): no Origin.
assert.equal(assetLibraryRequestAuthorized(req('GET', { 'sec-fetch-site': 'same-origin' })), true, 'in-app GET search must be allowed');
assert.equal(assetLibraryRequestAuthorized(req('GET', { 'sec-fetch-site': 'cross-site' })), false, 'cross-site GET refused');
assert.equal(assetLibraryRequestAuthorized(req('GET', {})), false, 'GET without Sec-Fetch-Site refused');
assert.equal(assetLibraryRequestAuthorized(req('GET', { 'sec-fetch-site': 'same-origin' }, '192.168.1.5')), false, 'non-loopback refused');
assert.equal(assetLibraryRequestAuthorized(req('GET', { 'sec-fetch-site': 'same-origin', host: 'evil.example' })), false, 'rebinding host refused');

// Import POST keeps the write rule.
assert.equal(assetLibraryRequestAuthorized(req('POST', { 'sec-fetch-site': 'same-origin', origin: 'http://localhost:5299' })), true, 'same-origin POST allowed');
assert.equal(assetLibraryRequestAuthorized(req('POST', { 'sec-fetch-site': 'same-origin' })), false, 'POST without Origin refused');
assert.equal(assetLibraryRequestAuthorized(req('POST', { 'sec-fetch-site': 'same-origin', origin: 'http://evil.example' })), false, 'foreign Origin refused');

console.log('asset-library plugin auth: ok');
