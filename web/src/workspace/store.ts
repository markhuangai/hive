import type { Agent } from '../features/agents/agent';
import type { Company } from '../features/organization/company';
import type { Board } from '../features/tickets/board';
import type {
  Organization,
  OrganizationInput,
  OrganizationRejection,
} from '../features/organization/reporting';
export interface SetupInput {
  companyName: string;
  rootManagerName: string;
}

export type SetupField = keyof SetupInput;

export interface Workspace {
  company: Company;
  rootAgent: Agent;
  board: Board;
}

export interface WorkspaceStore {
  saveOrganization(
    input: OrganizationInput,
  ): Promise<
    | { status: 'saved'; organization: Organization }
    | OrganizationRejection
    | { status: 'failed'; failure: { operation: 'org-save'; errorType: string } }
  >;
}
