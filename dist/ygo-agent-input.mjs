// Feature layout adapted from sbl1996/ygo-agent/ygoinf/ygoinf/features.py (MIT).
import {describePrompt, selectionResponse, selectionValid} from './choices.mjs';
import {modelCodes} from './data/ygo-agent-cards.mjs';

export const maxActions = 24;
const cardIds = new Map(modelCodes.map((code, index) => [code, index + 1]));
const zones = [[1, null], [2, 'hand'], [4, 'monsters'], [8, 'spells'], [16, 'grave'], [32, 'banished'], [64, 'extra']];
const zoneIds = new Map(zones.map(([location], index) => [location, index + 1]));
const phaseIds = new Map([1,2,4,8,16,32,64,128,256,512].map((code, index) => [code, index]));
const positionIds = {1:1, 2:2, 3:3, 4:4, 5:5, 8:6, 10:7, 12:8};
const cardTypes = [1,2,4,16,32,64,128,256,512,1024,2048,4096,8192,16384,65536,131072,262144,524288,1048576,2097152,4194304,8388608,16777216,33554432,67108864];
const messages = {11:1, 16:2, 15:3, 20:4, 19:5, 12:6, 13:7, 10:8, 26:9, 14:10, 18:11, 24:13, 141:14, 143:15};
const systemEffects = [1050,1051,1052,1054,1055,1056,1057,1058,1059,1060,1061,1062,1063,1064,1066,1067,1068,1069,1070,1071,1072,1073,1074,1075,1076,1080,1081,1150,1151,1152,1153,1154,1155,1156,1157,1158,1159,1160,1161,1162,1163,1164,1165,1166,1167,1168,1169,1190,1191,1192,1193,1,30,31,80,81,90,91,92,93,94,95,96,97,98,200,203,210,218,219,220,221,222,221,1621,1622];
const effectIds = new Map(systemEffects.map((id, index) => [id, index + 16]));
const key = (player, location, seq) => [player, location, seq].join('/');
const flagIndex = mask => mask > 0 ? 32 - Math.clz32(mask) : 0;
const clamp = (number, limit) => Math.min(limit, Math.max(0, number));
function writeUint16(row, offset, number) {
  row[offset] = (number >>> 8) & 255;
  row[offset + 1] = number & 255;
}

export function unsupportedYgoCards(deck) {
  return [...new Set([...deck.main, ...deck.extra, ...deck.side])].filter(code => !cardIds.has(code));
}

export function encodeBoard(view, player, catalog) {
  const cards = new Uint8Array(160 * 41), global = new Uint8Array(23);
  const locations = new Map();
  let next = 0;
  writeUint16(global, 0, view.lp[player]);
  writeUint16(global, 2, view.lp[player ^ 1]);
  const phase = phaseIds.get(view.phaseCode) ?? 0;
  global.set([clamp(view.turn,16), phase, Number(player === 0), Number(view.turnPlayer === player)], 4);
  for (const [side, controller] of [player, player ^ 1].entries()) {
    for (const [location, field] of zones) {
      const entries = field ? view.players[controller][field] : Array.from({length:view.players[controller].deckCount}, () => ({position:8}));
      global[8 + side * 7 + zoneIds.get(location) - 1] = entries.filter(Boolean).length;
      for (const [seq, entry] of entries.entries()) {
        if (!entry || next >= 160) continue;
        const id = cardIds.get(entry.code) ?? 0;
        const data = entry.code ? catalog.get(entry.code) : null;
        const row = cards.subarray(next * 41, ++next * 41);
        writeUint16(row, 0, id);
        row[2] = zoneIds.get(location);
        row[3] = [4,8,16].includes(location) ? seq + 1 : 0;
        row[4] = side;
        const position = positionIds[entry.position] ?? 0;
        row[5] = [1,2,64].includes(location) && [2,6,7].includes(position) ? 7 : position;
        if (data) {
          row[7] = flagIndex(data.attribute);
          row[8] = flagIndex(Number(data.race));
          row[9] = clamp(entry.level ?? entry.rank ?? data.level ?? 0, 13);
          row[11] = Number(Boolean(entry.status & 1));
          writeUint16(row, 12, entry.attack ?? data.attack ?? 0);
          writeUint16(row, 14, entry.defense ?? data.defense ?? 0);
          cardTypes.forEach((type, i) => { row[16 + i] = Number(Boolean(data.type & type)); });
        }
        locations.set(key(controller, location, seq), {index:next, id, unsupported: Boolean(entry.code && !id)});
      }
    }
  }
  return {cards, global, phase, locations};
}

function effectFields(row, description, code) {
  const desc = BigInt(description ?? 0);
  if (desc >= 1n << 20n) {
    const slot = Number(desc & 0xfffffn);
    row[6] = slot < 14 ? slot + 2 : 0;
    writeUint16(row, 1, cardIds.get(Number(desc >> 20n)) ?? 0);
  } else if (desc === 0n) {
    row[6] = 1;
    writeUint16(row, 1, cardIds.get(code) ?? 0);
  } else {
    row[6] = effectIds.get(Number(desc)) ?? 0;
  }
}

export function encodeActions(message, board, selected = []) {
  const type = message.type, msg = messages[type];
  if (!msg) return [];
  const prompt = describePrompt(message);
  const singlePlace = prompt.place && message.count === 1;
  const attributes = type === 141 && message.count === 1;
  const cards = type === 15 && message.min > 0
    || type === 20 && message.min === message.max && message.min > 0 && message.selects.every(c => (c.release_param || 1) === 1);
  if (prompt.multiple && !singlePlace && !attributes && !cards) return [];
  if (type === 26 && (message.unselect_cards.length || (message.can_cancel && !message.can_finish))) return [];
  const actions = [];
  for (const [index, choice] of prompt.choices.entries()) {
    if (selected.includes(index)) continue;
    const {response, card} = choice;
    if (type === 143 && (Number(message.options[index]) < 1 || Number(message.options[index]) > 12)) return [];
    const row = new Uint8Array(12);
    row[3] = msg;
    const known = card && board.locations.get(key(card.controller,card.location,card.sequence));
    // A search may expose IDs of cards in the bot's own Deck or hand.
    const ownCode = card?.controller === message.player ? card.code : 0;
    if (known?.unsupported || (ownCode && !cardIds.has(ownCode))) return [];
    row[0] = known?.index ?? 0;
    writeUint16(row, 1, known?.id || cardIds.get(ownCode) || 0);
    if (type === 11) {
      row[4] = [4,3,2,5,1,8,0,0][response.action];
      row[7] = response.action === 6 ? 1 : response.action === 7 ? 3 : 0;
    } else if (type === 10) {
      row[4] = response.action === 0 ? 8 : response.action === 1 ? (card.can_direct ? 7 : 6) : 0;
      row[7] = response.action === 2 ? 2 : response.action === 3 ? 3 : 0;
    } else if (type === 16) row[4] = response.index == null ? 9 : 8;
    else if (type === 12 || type === 13) row[4] = response.yes ? 8 : 9;
    else if (type === 14) row[4] = 8;
    else if (type === 19) row[8] = positionIds[response.position];
    else if (type === 26) row[5] = Number(response.index == null);
    else if (type === 143) row[9] = Number(message.options[index]);
    else if (attributes) row[11] = flagIndex(card.value);
    else if (singlePlace) row[10] = (card.player === message.player ? 0 : 15) + (card.location === 4 ? 1 : 8) + card.sequence;
    if (row[4] === 8) effectFields(row, type === 14 ? message.options[index] : card?.description ?? message.description, ownCode || modelCodes[(known?.id || 0) - 1]);
    actions.push({row, response:response || (!cards && selectionResponse(message, prompt, [index])), index});
  }
  if (cards && selected.length < prompt.max && selectionValid(message, selected)) {
    const row = new Uint8Array(12);
    row[3] = msg;
    row[5] = 1;
    actions.push({row, finish:true});
  }
  return actions;
}
