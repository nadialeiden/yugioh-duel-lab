import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {modelCodes} from '../dist/data/ygo-agent-cards.mjs';
import {ygoAgentPresets} from '../dist/data/ygo-agent-decks.mjs';
import {safeView, validateDeck} from '../dist/model.mjs';
import {encodeActions, encodeBoard, unsupportedYgoCards} from '../dist/ygo-agent-input.mjs';

const data = name => JSON.parse(readFileSync(new URL(`../dist/data/${name}.json`, import.meta.url), 'utf8'));
const cards = new Map(data('catalog').map(card => [card.code, card]));

test('trained presets are AE legal and all three sections use the pinned vocabulary', () => {
  const rules = data('ae-rules');
  const releases = new Map(Object.entries(data('starters').releases).map(([code, item]) => [Number(code), item]));
  assert.equal(new Set(modelCodes).size, 864);
  const outside = 4294967295;
  for (const deck of ygoAgentPresets) {
    assert.deepEqual(validateDeck(deck, cards, rules, releases), []);
    assert.deepEqual(unsupportedYgoCards(deck), []);
    for (const section of ['main', 'extra', 'side']) {
      assert.deepEqual(unsupportedYgoCards({...deck, [section]:[...deck[section], outside]}), [outside]);
    }
  }
});

test('observation keeps concealed card identities out of the model input', () => {
  const code = ygoAgentPresets[0].main[0];
  const empty = {deckCount:1,hand:[],monsters:[],spells:[],grave:[],banished:[],extra:[]};
  const hand = [{code,position:8}];
  const players = [{...empty,hand},{...empty,hand,monsters:[{code,position:8},{code,position:1}]}];
  const view = safeView({players,lp:[8000,8000],turn:1,turnPlayer:0,phaseCode:4}, 0);
  const {locations} = encodeBoard(view,0,cards);
  assert.equal(locations.get('0/1/0').id, 0);
  assert.ok(locations.get('0/2/0').id > 0);
  assert.equal(locations.get('1/2/0').id, 0);
  assert.equal(locations.get('1/4/0').id, 0);
  assert.ok(locations.get('1/4/1').id > 0);
});

test('chain pass is encoded only when legal and complex sums defer to Standard', () => {
  const board = {locations:new Map()};
  const code = ygoAgentPresets[0].main[0];
  const chain = {type:16,player:0,selects:[{code,controller:0,location:2,sequence:0}]};
  const optional = encodeActions(chain, board);
  assert.deepEqual(optional.map(action => action.response), [{type:8,index:0},{type:8,index:null}]);
  assert.equal(optional[1].row[4], 9);
  assert.equal(encodeActions({...chain,forced:true}, board).length, 1);
  assert.deepEqual(encodeActions({type:23}, board), []);
});

test('unsupported opposing cards share public stats and defer explicit target choices to Standard', () => {
  const vocabulary = new Set(modelCodes);
  const outside = [...cards.values()].find(card => card.attack === 1600 && !vocabulary.has(card.code));
  const empty = {deckCount:1,hand:[],monsters:[],spells:[],grave:[],banished:[],extra:[]};
  const players = [empty,{...empty,monsters:[{code:outside.code,position:1},{code:outside.code,position:8}]}];
  const board = encodeBoard(safeView({players,lp:[8000,8000],turn:1,turnPlayer:0},0),0,cards);
  const attack = index => board.cards[(index-1)*41+12]*256 + board.cards[(index-1)*41+13];
  const faceUp = board.locations.get('1/4/0');
  const faceDown = board.locations.get('1/4/1');
  assert.equal(faceUp.id, 0);
  assert.equal(attack(faceUp.index), 1600);
  assert.equal(attack(faceDown.index), 0);
  const choose = sequence => encodeActions({type:15,player:0,min:1,max:1,
    selects:[{controller:1,location:4,sequence,code:outside.code}]},board);
  assert.deepEqual(choose(0), []);
  assert.equal(choose(1).length, 1);
});
