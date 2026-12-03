/**
 * Outcome of attempting to advance an issue card on the project board to `Done`.
 */
export type BoardTransitionOutcome =
  | 'moved'
  | 'noop_already_at_or_ahead'
  | 'noop_not_an_issue'
  | 'noop_unknown_status'
  | 'skipped_no_board_config';

/**
 * Per-ticket audit result produced after finalizing a staging promotion.
 */
export interface TicketPromotionOutcome {
  readonly issueNumber: number;
  readonly labelAdded: boolean;
  readonly boardTransition: BoardTransitionOutcome;
}

/**
 * Input contract for finalizing a staging promotion after `main` fast-forwards.
 */
export interface FinalizePromotionRequest {
  readonly repository: string;
  readonly headSha: string;
  readonly ticketNumbers: readonly number[];
}

/**
 * Outbound port responsible for labeling promoted tickets and advancing
 * their cards on the project board after `main` has been promoted.
 */
export interface PromotionFinalizerPort {
  finalizeStagingPromotion(
    request: FinalizePromotionRequest
  ): Promise<readonly TicketPromotionOutcome[]>;
}
