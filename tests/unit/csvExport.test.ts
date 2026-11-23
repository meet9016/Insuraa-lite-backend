/**
 * The CSV every Export button downloads (core/http/csv.ts): opens correctly in Excel, keeps long
 * numbers exact, never runs a value as a formula, and uses India dates.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { indiaDay, toCsv } from '../../src/core/http/csv.js';

const line = (v: unknown) => toCsv([[v]]).replace(/^﻿/, '').trim();

test('starts with a byte-order mark, so Excel reads ₹ and Indian names correctly', () => {
  assert.equal(toCsv([['₹']]).charCodeAt(0), 0xfeff);
});

test('long numbers and leading zeros stay exact in Excel', () => {
  assert.equal(line('1234567890123456'), '"=""1234567890123456"""');
  assert.equal(line('0098765'), '"=""0098765"""');
});

test('ordinary values are unchanged', () => {
  assert.equal(line('9876543210'), '"9876543210"', 'a 10-digit mobile shows fine');
  assert.equal(line('3604.00'), '"3604.00"');
  assert.equal(line('0.50'), '"0.50"');
  assert.equal(line('0'), '"0"');
  assert.equal(line(12), '"12"');
  assert.equal(line(null), '""');
  assert.equal(line('He said "hi"'), '"He said ""hi"""');
});

test('a value from a customer can never run as a formula', () => {
  for (const bad of ['=1+1', '+SUM(A1)', '-2+3', '@cmd', '=HYPERLINK("http://x")']) assert.ok(line(bad).startsWith(`"'`), bad);
  assert.equal(line('-12.50'), '"-12.50"', 'a negative amount stays a number');
});

test('dates are India dates', () => {
  assert.equal(indiaDay(new Date('2026-11-23T19:00:00Z')), '2026-11-24', 'half past midnight in India is the next day');
  assert.equal(indiaDay(new Date('2026-11-23T00:00:00Z')), '2026-11-23');
  assert.equal(indiaDay(null), '');
});
