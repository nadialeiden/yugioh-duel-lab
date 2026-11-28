import {describePrompt, selectionResponse, selectionValid} from './choices.mjs';
import {encodeActions, encodeBoard, maxActions} from './ygo-agent-input.mjs';

export class YgoAgent {
  constructor() {
    this.worker = new Worker(new URL('./vendor/litert/ygo-agent-worker.js', import.meta.url));
    this.history = [];
    this.worker.onmessage = ({data}) => {
      if (data.error) this.finish(new Error(data.error));
      else this.finish(null, data.probabilities);
    };
    this.worker.onerror = () => this.finish(new Error('The YGO Agent worker could not run.'));
  }

  finish(error, result) {
    if (!this.pending) return;
    const {timer, resolve, reject} = this.pending;
    this.pending = null;
    clearTimeout(timer);
    if (error) reject(error);
    else resolve(result);
  }

  request(data, timeout) {
    return new Promise((resolve, reject) => {
      if (this.pending || this.closed) return reject(new Error('The YGO Agent worker is unavailable.'));
      const timer = setTimeout(() => this.finish(new Error('YGO Agent took too long to respond.')), timeout);
      this.pending = {timer, resolve, reject};
      try { this.worker.postMessage(data); }
      catch (error) { this.finish(error); }
    });
  }

  load() { return this.request({type:'load'}, 125000); }

  close() {
    this.closed = true;
    this.worker.terminate();
    this.finish(new Error('The YGO Agent duel ended.'));
  }

  historyTensor(turn) {
    const tensor = new Uint8Array(32 * 14);
    this.history.forEach(({row, turn: previousTurn, phase}, i) => {
      tensor.set(row, i * 14);
      tensor[i * 14] = 0;
      tensor[i * 14 + 12] = Math.min(16, turn - previousTurn);
      tensor[i * 14 + 13] = phase;
    });
    return tensor;
  }

  async choose(message, view, catalog) {
    const board = encodeBoard(view, message.player, catalog);
    const prompt = describePrompt(message);
    const selected = [];
    let inferred = false;
    while (true) {
      const choices = encodeActions(message, board, selected);
      if (!choices.length || choices.length > maxActions) return null;
      let action = choices[0];
      if (choices.length > 1) {
        const actions = new Uint8Array(maxActions * 12);
        choices.forEach(({row}, index) => actions.set(row, index * 12));
        const probabilities = await this.request({
          type:'score', actions, cards:board.cards, global:board.global, history:this.historyTensor(view.turn),
        }, 8000);
        if (!Array.isArray(probabilities) || probabilities.length !== maxActions
          || !probabilities.slice(0, choices.length).every(Number.isFinite)) throw new Error('YGO Agent returned invalid scores.');
        const best = choices.reduce((current, _, i) => probabilities[i] > probabilities[current] ? i : current, 0);
        action = choices[best];
        inferred = true;
      }
      this.history.unshift({row:action.row, turn:view.turn, phase:board.phase});
      if (this.history.length > 32) this.history.pop();
      if (action.response) return {response:action.response, inferred};
      if (!action.finish) selected.push(action.index);
      if (action.finish || selected.length === prompt.max) {
        if (!selectionValid(message, selected)) throw new Error('YGO Agent produced an incomplete selection.');
        return {response:selectionResponse(message, prompt, selected), inferred};
      }
    }
  }
}
