import { create, type MessageInitShape } from "@bufbuild/protobuf";
import {
  ConsumeGrantSchema, GetSessionStateSchema, GetSessionState_Section, RequestApprovalSchema,
} from "@circus/proto/circus/v1/worker_link_pb";
import type { ApprovalSubject } from "./approvals.js";
import type { SessionCore } from "./session-core.js";

const GRANT_BUDGET_MS = 20_000;

/** Lease-scoped approval operations shared by runtimes with different tool hooks. */
export class ApprovalRpc {
  constructor(private readonly core: SessionCore, private readonly device: string, private readonly grantBudgetMs = GRANT_BUDGET_MS) {}

  async readGrants() {
    const { state } = await this.core.ops.call({
      case: "getState", value: create(GetSessionStateSchema, { sections: [GetSessionState_Section.GRANTS] }),
    });
    if (state?.readOnly || state?.deleting) {
      this.core.release(state.deleting);
      return [];
    }
    return state?.grants.filter((grant) => grant.device === this.device) ?? [];
  }

  consumeGrant({ tool, matchKey }: ApprovalSubject, toolUseId: string, turnNo: bigint) {
    return this.core.ops.call({
      case: "consumeGrant",
      value: create(ConsumeGrantSchema, { tool, device: this.device, matchKey, toolUseId, turnNo }),
    }, { budgetMs: this.grantBudgetMs });
  }

  async requestApproval(approval: MessageInitShape<typeof RequestApprovalSchema>) {
    // The control plane records APPROVAL_PENDING. The call's view event goes first.
    await this.core.publisher.flush();
    return this.core.ops.call({ case: "requestApproval", value: create(RequestApprovalSchema, approval) });
  }
}
