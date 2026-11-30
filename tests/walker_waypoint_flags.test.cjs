'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const walkerModel = require('../reconstruction/app/ui/walker-model.js');
const flags = require('../reconstruction/walker-flags.js');

test('canStand exige tile vista e rejeita NotPathable em todos os tipos', () => {
  assert.equal(walkerModel.canStand(0b001), true);
  assert.equal(walkerModel.canStand(0b011), false);
  assert.equal(walkerModel.canStand(0b1001), true);
});

test('canStand rejects NotWalkable and out-of-map tiles', () => {
  assert.equal(walkerModel.canStand(0b101), false);
  assert.equal(walkerModel.canStand(0b111), false);
  assert.equal(walkerModel.canStand(0b000), false);
  assert.equal(walkerModel.canStand(0b010), false);
  assert.equal(walkerModel.canStand(0b1000), false);
});

test('modelo publicado usa a mesma regra de flags que o leitor OTMM', () => {
  for (let byte = 0; byte < 256; byte++) {
    assert.equal(walkerModel.canStand(byte), flags.canStand(byte));
    assert.equal(walkerModel.canRoute(byte), flags.canStand(byte));
    assert.equal(walkerModel.tileIssue(byte), flags.tileIssue(byte));
  }
});

test('canRoute keeps NotPathable tiles out of automatic routes', () => {
  assert.equal(walkerModel.canRoute(0b001), true);
  assert.equal(walkerModel.canRoute(0b011), false);
  assert.equal(walkerModel.canRoute(0b101), false);
  assert.equal(walkerModel.canRoute(0b111), false);
  assert.equal(walkerModel.canRoute(0b000), false);
  assert.equal(walkerModel.canRoute(0b1000), false);
});
