import { listOf, nonblank, nonnegativeInteger, oneOf, shape, text } from './schema';
import type { Infer } from './schema';

const basisFields = shape({ note: text, argumentIds: listOf(nonblank) }, { inputIds: listOf(nonblank) });
export type VerdictBasis = Infer<typeof basisFields>;

export function validVerdictBasis(value: unknown): value is VerdictBasis {
  return basisFields(value) && value.note.length <= 2000 && value.note === value.note.trim() &&
    (value.note.length > 0 || value.argumentIds.length > 0 || !!value.inputIds?.length) && value.argumentIds.length <= 40 &&
    (!value.inputIds || new Set(value.inputIds).size === value.inputIds.length) &&
    new Set(value.argumentIds).size === value.argumentIds.length;
}

/** 只保存论点、用户输入和在途发言的引用，正文仍由原消息提供。 */
export const debateState = shape({
  version: nonnegativeInteger,
  phase: oneOf(['ready', 'speaking', 'waiting', 'blocked', 'ended']),
  arguments: listOf(shape({
    id: nonblank,
    side: oneOf(['pro', 'con']),
    respondsTo: listOf(nonblank),
  }, { parentId: nonblank })),
  inputs: listOf(shape({ id: nonblank })),
}, {
  reason: text,
  basis: validVerdictBasis,
  verdict: oneOf(['pro', 'con', 'draw', 'stop']),
  active: shape({ id: nonblank, inputIds: listOf(nonblank) }, { turn: nonblank }),
});

export type DebateState = Infer<typeof debateState>;
