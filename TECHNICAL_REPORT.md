# Duel Lab engineering report

This report follows a duel from deck selection to the next move. It describes the browser architecture, the three hand-written difficulty levels, and the optional YGO Agent integration.

## 1. One rules engine, multiple opponents

Duel Lab is a static JavaScript application. **OCGCore** runs in the browser through a WebAssembly binding and loads individual Project Ignis Lua card effects from a compressed bundle. The JavaScript application manages sessions, controls, previews, presentation, and bot policies. When a policy wants to make a play, the core supplies the permissible actions and resolves the chosen action under OCG rules.

```mermaid
flowchart LR
  Decks["AE decks"] --> Validate["Check AE legality and, for YGO Agent, its deck vocabulary"]
  Validate --> Session["DuelSession"]
  Session <--> Core["OCGCore WASM and Lua effects"]
  Session --> View["Player-specific view and current prompt"]
  View --> Human["Decision panel"]
  View --> Rules["Beginner, Standard, Expert"]
  View --> Features["YGO Agent feature encoder"]
  Features <--> Worker["LiteRT WASM worker with trained weights"]
  Human --> Response["Response to current prompt"]
  Rules --> Response
  Features --> Response
  Response --> Session
  View --> Playback["Board, chain playback, duel log, review"]
```

| Layer | Code | Responsibility |
| --- | --- | --- |
| Application | [app.mjs](dist/app.mjs), [duel-render.mjs](dist/duel-render.mjs) | Setup, workshop, decisions, and the browser UI |
| Rules adapter | [engine.mjs](dist/engine.mjs), [choices.mjs](dist/choices.mjs) | Start the core, step messages, query state, map prompts to response objects |
| Decks and views | [model.mjs](dist/model.mjs), [data.mjs](dist/data.mjs) | Imports, legality, card metadata, and hidden-information projection |
| Heuristics | [bot.mjs](dist/bot.mjs), [bot-strategy.mjs](dist/bot-strategy.mjs) | Rank legal actions with hand-written rules and bounded searches |
| Trained policy | [ygo-agent-input.mjs](dist/ygo-agent-input.mjs), [ygo-agent.mjs](dist/ygo-agent.mjs), [ygo-agent-worker.js](dist/vendor/litert/ygo-agent-worker.js) | Encode observations, run model inference, and map scores back to legal actions |
| Rooms and access | [serve.mjs](serve.mjs), [network.mjs](dist/network.mjs), [server](server) | Static assets, demo sign-in, and peer connections |

### From decks to a decision

1. Validate Main, Extra, and Side counts and card types against the bundled English (Asia) snapshot. Use Konami IDs for copy limits so alternate artwork cannot bypass restrictions. Decks and display names are stored per profile in the current browser.
2. Create an OCG Master Rule 5 session at 8,000 LP with five opening cards. A four-word seed drives the explicit Fisher–Yates shuffle of both Main Decks and is also passed to the engine. Each card passcode resolves to metadata and a Lua script through core callbacks.
3. Ask the core to process messages until it terminates or needs input. The adapter keeps a chronological chain journal and updates snapshots of the board, hands, piles, phase, and LP. Selection hints identify operations such as discarding and searching. The renderer can replay chain events that were emitted in a single engine batch.
4. For a decision, construct the current player’s view. Mask opposing hand identities and face-down field, Extra Deck, and banished cards. Keep public information such as LP, GY, and activated chain links.
5. Use the engine’s prompt candidates, wait for any required confirmation or policy choice, then send a typed response bound to the current prompt ID and actor. Follow-up prompts handle costs, target selection, positioning, and materials. A stale response is ignored by the session.

In Practice the human and both kinds of bot use this same loop. In Local Duel the host browser runs it, validates both decks, and sends the guest’s projected view. The LAN server forwards messages over WebSockets. The Vercel site serves the static browser app and uses PeerJS/WebRTC for hosted rooms. Signed session cookies guard the entry and asset routes. Room state lives in memory and practice state lives in the tab. [Architecture reference](ARCHITECTURE.md)

## 2. How the rule-based bot makes decisions

The bot is a deterministic scoring policy for a given prompt, snapshot, and its recorded observations. Most prompts are handled greedily with `argmax`. Each turn consists of repeated calls as the core alternates between processing and issuing new prompts. The two bounded searches are attack planning and legal material selection.

### Main Phase

The initial score for a named card is approximately its priority-table value plus `printed_ATK / 200`. Unlisted cards start at 50. Typical action offsets are +30 for Normal Summon, +50 for Special Summon, and +60 for activation. Reactive activation and phase actions get separate baselines. The policy then applies situational bonuses, penalties, and overrides.

- **Start the engine of the deck.** Legal starter actions typically receive +40. When Martha’s hand effect is available, Normal Summons receive a penalty. This tends to preserve the Normal Summon while Martha brings herself and Elis onto an empty field.
- **Preserve resources.** Ash Blossom and other hand traps receive a low Normal Summon score. If the opponent has an active draw tax, Standard and Expert discount Special Summons. If an end-board piece is already present, many Extra Deck conversions are discounted.
- **Score board breakers by expected use.** Raigeki scores 240 against multiple opposing monsters, 130 against one, and −90 against none. Harpie’s Feather Duster responds similarly to occupied opposing Spell/Trap zones.
- **Apply deck sequencing.** Expert boosts Swordsoul Emergence when Mo Ye is missing and prefers Longyuan after Chixiao. It also boosts paths into Magnifica and changes priorities for decks such as Rescue-ACE, Salamangreat, and Labrynth.
- **Control repeated elective activations.** After two selections of an effect under the same turn, player, card, location, and effect ID, its score drops to −100. The engine applies actual card-text restrictions.

### Chain windows, targets, and costs

The chain evaluator looks at the latest link, who activated it, and whether a known starter or end-board threat is involved. A known opposing starter or boss gives a threat score of 105 versus 64 for a generic identified effect. Ash Blossom can inherit that threat score. Called by the Grave gets a stronger score against a hand trap on the current opposing chain. Some cards use board and LP context, such as reserving Nibiru for a sufficiently developed opposing board.

The policy takes the highest-ranked eligible response when the window is mandatory or the score meets its threshold. The cutoff is 48 for Beginner and Standard and 42 for Expert. Beginner also subtracts 40 from several hand-trap responses, making it more likely to pass weaker interactions. The player can inspect every action in the Decision panel and the core remains the source of legal timing.

Target ranking changes with the prompt hint and current card effect. For removal, prefer a visible threat or boss. For discards, preserve single-copy hand traps and favor duplicates or cards with GY value. For a search, favor missing pieces. For example, an Exosister search can favor Martha on an appropriate board or Returnia when there is already a monster.

For a multi-card prompt, sort candidate indices by these weights, then walk subsets in that order. Return the first subset that satisfies `selectionValid`, with a cap of 100,000 visited nodes. An exact sum can use more than one possible material value per card. An open-ended Ritual sum can exceed the required amount, with redundant material disallowed by the core’s count rule. The terminal selection is serialized in the format expected by that prompt.

### Battle search

For each legal attacker, simulate viable targets using current ATK and the defender’s ATK or DEF. Assign 1,700 to the unknown strength of a face-down defender for scoring. Reward damage and removal, add a bonus for defeating known end-board pieces, and penalize trades or uncertain targets. An immediately lethal line scores at least 1,000, enough to dominate ordinary material and damage rewards.

The search removes the simulated defender and used attacker, then scores the best continuation. Beginner evaluates one attack, Standard up to two, and Expert up to four, with a shared 3,400-node cap. Only the first attack is submitted. The evaluator models visible combat and estimated face-down stats. Legal targets and chain responses enter through subsequent engine prompts, and the bot replans as the board changes.

| Difficulty | Main Phase | Chains | Attack depth |
| --- | --- | --- | --- |
| Beginner | Extra Normal Summon bias | More selective about hand traps | 1 |
| Standard | Starter, cost, and board heuristics | Contextual threat threshold | 2 |
| Expert | Additional deck-specific sequencing | Lower threshold for optional interaction | Up to 4 |

The [paired-mirror benchmark](tests/ai-benchmark.mjs) compares heuristic policies with identical deck builds and shuffle seeds in both seat orders. It is a controlled measure of relative strength inside the simulator. Results can vary with deck and matchup.

## 3. How YGO Agent integrates

Enable **Use YGO Agent (experimental)** in Practice. You can play any AE-legal deck from the library, including your saved builds. Only the **AI opponent’s deck** must use passcodes in the ordered vocabulary for the selected checkpoint. The mode ships dedicated Swordsoul Tenyi and Labrynth lists, and compatible saved decks also appear in the AI selector. When Start is pressed, the app checks both decks for AE legality and the AI deck for vocabulary coverage. The release vocabulary has 864 entries. It is the 2024 vocabulary associated with the release, which is narrower than the later card list on the upstream default branch. Eligible copies are matched by exact passcode, as the learned card embedding index depends on vocabulary order. [Pinned vocabulary](https://github.com/sbl1996/ygo-agent/blob/e319152f0b3083aa2fbe088c69f5208db4a0c2cc/scripts/code_list.txt)

The project author reports more than 100 million games for the earlier `0546_22750M` checkpoint. Duel Lab uses the subsequently published `0546_26550M.tflite` export from the same series. The release identifier is a training-step checkpoint name. It gives no measured assurance of strength on Duel Lab decks. The model scores action features with an RNN trained via reinforcement learning, with a policy output over candidate slots and a value output. Duel Lab uses the policy and carries the recurrent state within one duel. [Upstream training and release notes](https://github.com/sbl1996/ygo-agent#single-gpu-training) · [Checkpoint release](https://github.com/sbl1996/ygo-agent/releases/tag/v0.1)

### Observation and decision sequence

| Tensor | Shape per decision | Inputs |
| --- | --- | --- |
| Card features | `[1, 160, 41]` | Card indices, locations, control, positions, catalog flags, and visible stats |
| Global features | `[1, 23]` | LP, turn and phase, first player, active player, zone counts |
| Legal action features | `[1, 24, 12]` | References to card rows or known card IDs, prompt/action type, effect slot and options |
| Action history | `[1, 32, 14]` | Recent adapter choices, their phase, and elapsed turns |
| Recurrent state | Two `[1, 512]` float arrays | Hidden state and cell state, initialized to zero for each duel |

1. The encoder consumes `session.view(botPlayer)` and the current legal prompt. Hidden opposing cards preserve zone counts with identity index zero. A visible card outside the checkpoint’s vocabulary also uses index zero for identity and retains public features such as ATK and DEF. Some upstream features, including overlay rows and counters, are currently left unencoded.
2. Translate legal alternatives to rows and keep the exact engine response or original selection index next to each row. Effect descriptions use the current engine’s 20-bit slots. The upstream Python encoder documents an older 4-bit message format, so the JavaScript adapter reads the current description and packs its slot into the expected feature column.
3. If multiple alternatives are encodable, send the tensors to a dedicated browser worker. LiteRT.js runs the original TensorFlow Lite weights with WebAssembly. The worker keeps returned LSTM vectors and sends the 24 policy scores back. The adapter chooses the highest score among actual candidates and ignores padding. Single-option steps skip inference and still update the action history.
4. Eligible card-selection prompts can use repeated model choices inside one engine prompt. Each choice removes its index from the next selection set, with Finish available only when the engine’s selection rules permit it. The final index list is validated before submission.
5. Standard handles prompts with an explicit choice involving a visible card outside the vocabulary, unsupported prompt types, and prompts with more than 24 alternatives. Complex material sums are one example of an unsupported prompt type. The session rechecks actor, prompt ID, and duel status before applying any asynchronous result. A worker error during play switches that duel to Standard and tells the player. If the checkpoint cannot load at setup, the setup reports the error so the player can retry or choose Standard.

Practice Review shows how many prompts were scored by the model and how many were handled by Standard. Its JSON export also includes the checkpoint. Automatic empty-window passes and deterministic single-choice steps are outside those counts. These counters measure adapter coverage. The port uses the current AE core and snapshot encoding, which can differ from the historical training environment. [Upstream feature encoder](https://github.com/sbl1996/ygo-agent/blob/dbf5142d49aab2e6beb4150788d4fffec39ae3e5/ygoinf/ygoinf/features.py) · [LiteRT.js documentation](https://developers.google.com/edge/litert/web/get_started)

### Delivery and verification

The public app runs on Vercel. Deployment downloads the original checkpoint, validates a pinned SHA-256, and packages it with LiteRT’s compatibility WASM build as static assets. The local Node server prepares the runtime from the npm lockfile and downloads the verified checkpoint on its first request. The app loads about 29 MB of added model and runtime files only on a trained-mode start. Inference stays on the device.

```powershell
npm ci
npm start
npm test
npm run test:engine
npm run test:ai-benchmark
```

Run `npm run test:ygo-agent` while the local server is running. Set `BASE_URL` if it is listening anywhere other than `http://localhost:4173`. The browser check selects a saved Exosister list containing cards outside the vocabulary, verifies that the AI deck menu stays filtered, and exercises real checkpoint inference and Practice Review export at 390 px and 1440 px. Inference timing and memory use depend on the device. Source and notices are listed in [THIRD_PARTY.md](THIRD_PARTY.md).

Four browser-based smoke matches put YGO Agent against Standard with the same deck on both sides. Each pairing used seed `[50, 123, 456, 789]`, swapped the model’s seat, and stopped after turn 18 or 1,000 prompts. All four ran without engine errors. The table separates inference, deterministic single choices, and heuristic fallback.

| Mirror deck | Model’s seat | Scored prompts | Single choices | Standard fallback | Outcome for model |
| --- | --- | ---: | ---: | ---: | --- |
| Swordsoul Tenyi | First | 33 | 81 | 4 | Loss on turn 8 |
| Swordsoul Tenyi | Second | 49 | 50 | 5 | Win on turn 3 |
| Labrynth | First | 242 | 102 | 2 | Unfinished at the turn limit |
| Labrynth | Second | 304 | 42 | 5 | Unfinished at the turn limit |

This sample verifies that the checkpoint can drive live duels in both seats. Strength estimation would require multiple seeds, cross-deck matchups, and a way to score unfinished games.
