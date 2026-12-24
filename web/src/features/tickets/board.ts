import { v4 as randomUUID } from 'uuid';
import { z } from 'zod';
import { AgentIdSchema, type Agent } from '../agents/agent';
import { CompanyIdSchema } from '../organization/company';

export const BoardIdSchema = z.string().startsWith('board-').brand<'BoardId'>();
export type BoardId = z.infer<typeof BoardIdSchema>;

export const TicketPrefixSchema = z
  .string()
  .regex(/^[A-Z0-9]{1,4}$/)
  .brand<'TicketPrefix'>();
export type TicketPrefix = z.infer<typeof TicketPrefixSchema>;

export const BoardSchema = z.object({
  id: BoardIdSchema,
  companyId: CompanyIdSchema,
  ownerAgentId: AgentIdSchema,
  teamName: z.string().trim().min(1),
  prefix: TicketPrefixSchema,
  createdAt: z.iso.datetime(),
});
export type Board = z.infer<typeof BoardSchema>;

export interface BoardContext {
  board: Board;
  manager: Agent;
}

export const IssuedPrefixSchema = z.object({
  prefix: TicketPrefixSchema,
  boardId: BoardIdSchema,
  issuedAt: z.iso.datetime(),
});
export type IssuedPrefix = z.infer<typeof IssuedPrefixSchema>;

export function newBoardId(): BoardId {
  return BoardIdSchema.parse(`board-${randomUUID()}`);
}

const FALLBACK_PREFIX = 'HQ';

/** Uses the initials of a multi-word company name, or the first three characters of one word. */
export function deriveTicketPrefix(companyName: string): TicketPrefix {
  const words = companyName
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((word) => word.length > 0);
  const [first, ...rest] = words;
  if (first === undefined) {
    return TicketPrefixSchema.parse(FALLBACK_PREFIX);
  }
  const prefix =
    rest.length === 0
      ? first.slice(0, 3)
      : words
          .slice(0, 4)
          .map((word) => word.charAt(0))
          .join('');
  return TicketPrefixSchema.parse(prefix);
}
