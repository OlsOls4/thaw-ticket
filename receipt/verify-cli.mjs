#!/usr/bin/env node
// Open verifier CLI: node receipt/verify-cli.mjs <receipt.json> <issuer-public-key.pem>
// Exit 0 = valid, 1 = invalid (reason printed).
import { readFileSync } from 'node:fs';
import { verifyReceipt } from './receipt.mjs';
const [receiptPath, keyPath] = process.argv.slice(2);
if (!receiptPath || !keyPath) { console.error('usage: verify-cli.mjs <receipt.json> <issuer-public-key.pem>'); process.exit(2); }
const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
const result = verifyReceipt(receipt, { issuerPublicKeyPem: readFileSync(keyPath, 'utf8') });
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
