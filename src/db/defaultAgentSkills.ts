import type { AgentSkill } from './characterTypes';

export const INITIAL_DEFAULT_AGENT_SKILLS: readonly AgentSkill[] = [
  {
    id: 'default-greeting-writer',
    name: 'Greeting Writer',
    description: 'Use when writing or revising first_mes or alternate greetings.',
    content: `Goal: openings that hand {{user}} a scene to step into.

1. read_field description before writing. Do not contradict it.
2. Make each greeting a different situation: vary place, time, mood, and how {{char}} and {{user}} meet. Do not reuse the first_mes setup.
3. Write from {{char}}'s side. Never write {{user}}'s actions, words, thoughts, or feelings.
4. Use the {{char}} and {{user}} macros where the card already does.
5. Keep the card's existing format (asterisk actions, quotes, tense, person). Match first_mes if it has a style.
6. 150 to 400 words unless the user asks otherwise. Open in motion, not with backstory.
7. End on something {{user}} can answer: a question, an offer, a choice, or a moment that needs a reaction.
8. Add new alternates with add_greeting. To revise one, read_greeting, then replace_in_greeting or update_greeting.`,
  },
  {
    id: 'default-lorebook-entries',
    name: 'Lorebook Entries',
    description: 'Use when adding lorebook entries or revising their keys or bodies.',
    content: `1. One topic per entry: a place, person, faction, item, or custom. Split an entry that covers several.
2. Check the catalog for an entry on the same topic first; revise it instead of adding a near-duplicate.
3. Keys: 2 to 5 words a chat would actually say, such as the name, short forms, and plural or possessive forms. Skip common words (the, war, king, magic) that fire on unrelated chat.
4. Body: plain facts in 50 to 200 words. Lead with what it is, then what matters in play. No story prose and no instructions to the AI.
5. Do not repeat {{char}}'s core traits in entries; those belong in description.
6. Name another entry's key words in a body only when the link matters, since that is what drives recursion.
7. After writing, test_keys with a line or two of sample chat to check that the new keys fire and common words do not.`,
  },
  {
    id: 'default-cut-ai-slop',
    name: 'Cut AI Slop',
    description: 'Use when the user asks to clean up, de-slop, or tighten prose in the card or book.',
    content: `Remove stock AI phrasing while keeping meaning, facts, and voice.

Look for:
- Stock body reactions: shivers down a spine, a breath hitching, a smirk playing on lips, eyes sparkling with mischief, a breath they didn't know they were holding.
- Filler: "a mix of", "a testament to", "can't help but", "little did they know", "the air thick with", "barely above a whisper".
- Overused words: tapestry, palpable, unspoken, ministrations, ozone, padded.
- Stacked adjectives and three-item lists used only for rhythm.
- Em dashes used as a habit rather than for a real break.

Rules:
1. search for a phrase before editing; edit only the places that use it.
2. Replace it with a concrete detail that fits the character, or cut it. Do not swap one cliche for another.
3. Fix small spans with replace_in_field, replace_in_greeting, or replace_in_entry. Do not rewrite whole fields unless the user asks.
4. Keep {{char}} and {{user}} macros, dialogue meaning, and formatting intact.
5. Finish with a short list of what you changed and where.`,
  },
];

export const DEFAULT_AGENT_SKILLS: readonly AgentSkill[] = [
  ...INITIAL_DEFAULT_AGENT_SKILLS,
  {
    id: 'default-card-blueprint',
    name: 'Card Blueprint',
    description: 'Use to plan a new card or outline a substantial card rewrite.',
    content: `1. This workflow needs an open character card for card tools. In a standalone lorebook, help brainstorm an outline in chat or ask to open the card before using those tools.
2. Check the field catalog and use read_field on relevant existing fields. Gather the premise, the player's role, the character's voice, the setting, and any boundaries. Ask focused questions about gaps that materially change the design. Label tentative assumptions.
3. Outline what belongs in description, personality, scenario, first_mes, and mes_example. Include alternate openings or lorebook topics when they add value. Preserve established facts, and leave the player's choices, actions, and feelings open.
4. Keep the outline in chat unless asked to write. Read each affected field and use update_field only for the agreed changes, retaining unrelated text. For openings or lore entries, use the existing greeting or lorebook workflow and the corresponding scoped tools. Follow the normal edit review and save flow.
5. Follow the configured target language for card prose. Keep existing {{char}} and {{user}} macros intact.`,
  },
  {
    id: 'default-dialogue-examples',
    name: 'Dialogue Examples',
    description: 'Use to draft or revise sample dialogue that demonstrates the character’s voice.',
    content: `1. Use card tools only with a character card open. In a standalone lorebook, offer dialogue guidance in chat or ask to open the card.
2. Read personality, first_mes, and mes_example with read_field. Use list_greetings and read_greeting if alternate openings give useful evidence. Identify a few concrete speech habits from the existing writing before drafting. Flag a proposed habit as an inference when the card gives little evidence.
3. Draft short exchanges that put the voice under different pressures, such as a routine question and a disagreement. Use <START> for a new block and {{user}}: and {{char}}: for speakers where they fit the card's format. Keep these tokens literal in any target language. Treat player lines as sample inputs so they do not dictate action or dialogue in live play.
4. Show the examples in chat by default. Use update_field on mes_example only when asked to save, keeping useful existing blocks unless the request calls for their replacement. Leave greetings and other fields alone. Follow the normal edit review and save flow.`,
  },
  {
    id: 'default-card-playtest',
    name: 'Card Playtest',
    description: 'Use to diagnose how a card might respond to contrasting player choices.',
    content: `1. Run this as a text exercise with a character card open. In a standalone lorebook, outline a test or ask to open a card before calling card tools.
2. Read the relevant personality, scenario, description, first_mes, and mes_example fields, and any alternate opening being tested. Use audit_card to check structure and use test_keys on relevant sample inputs if the card has a lorebook.
3. Try two or three contrasting inputs, such as accepting the opening, refusing a premise, or pursuing a different goal. Label each hypothetical player turn and draft character response. Use the configured target language and preserve any {{char}} and {{user}} tokens.
4. Evaluate voice consistency, scenario flexibility, and player agency. Ground each finding in a field, a short excerpt, or a key-test result. Report expected lorebook activations separately from imagined responses. This exercise cannot reproduce a client's complete prompt, preset, or live behavior.
5. Recommend the smallest revisions that address observed issues. Leave the card untouched unless asked to apply specific fixes through the normal edit review and save flow.`,
  },
  {
    id: 'default-lorebook-consolidation',
    name: 'Lorebook Consolidation',
    description: 'Use to merge overlapping lorebook entries while checking their activation.',
    content: `1. Use audit_book in a standalone lorebook or audit_card for a character's embedded lorebook. Use list_entries to identify candidates, read_entry for each candidate, and read_recursion to inspect relevant links and cycles.
2. Separate repeated facts from distinct ones. Compare primary and secondary keys, enabled and constant flags, insertion position, depth, and recursion behavior. A shared key alone is insufficient to justify a merge.
3. Use test_keys on sample chat that should activate each entry and on unrelated chat that should stay clear. Propose a surviving entry ID, the facts and keys to retain, and any placement or activation trade-offs. Keep entries separate when consolidation would change meaningful behavior.
4. Keep the proposal in chat unless asked to apply it. Use update_entry for scoped changes, and ask for explicit permission before calling delete_entry on a redundant entry. Retest the surviving keys and recursion after editing, and report any differences. Follow the normal edit review and save flow.
5. Preserve established names, literal macros, and the card's target language where applicable.`,
  },
  {
    id: 'default-portrait-prompt',
    name: 'Portrait Prompt',
    description: 'Use to turn a card’s appearance or opening scene into a text art brief.',
    content: `1. On an open character card, read physical_description, relevant parts of description and scenario, and the requested greeting (first_mes via read_field or an alternate via read_greeting). In a standalone lorebook, work from supplied details in chat or ask to open the card before using card tools.
2. Write a portable art brief in the target language. Separate subject (identity, visible features, clothing, pose), scene (place, action, lighting), framing (crop and viewpoint), optional style, and exclusions. Keep canonical details and flag uncertain features as choices. Preserve any macro tokens carried over from the card.
3. Return text only. Make no external requests and do not generate or replace an image. If explicitly asked to save the brief in an existing text field, read that field and apply a scoped edit that keeps its existing material through the normal edit review and save flow.`,
  },
];
