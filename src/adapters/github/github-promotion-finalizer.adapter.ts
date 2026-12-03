import type {
  BoardTransitionOutcome,
  FinalizePromotionRequest,
  PromotionFinalizerPort,
  TicketPromotionOutcome,
} from '../../domain/ports/promotion-finalizer.port.js';
import {
  GitHubApiError,
  type HttpFetchFn,
  type HttpResponseLike,
} from './github-pr-context.adapter.js';

/**
 * Single-select option IDs for a GitHub Projects v2 Status field.
 */
export interface ProjectBoardStatusOptions {
  readonly backlog: string;
  readonly ready: string;
  readonly inProgress: string;
  readonly inReview: string;
  readonly inDevQa: string;
  readonly done: string;
}

/**
 * GitHub Projects v2 identifiers required for monotonic board transitions.
 */
export interface ProjectBoardConfig {
  readonly projectId: string;
  readonly statusFieldId: string;
  readonly options: ProjectBoardStatusOptions;
}

/**
 * Verified board configuration for Project #2 ("Libros Leidos") in
 * `SergioLopez000/android-book-tracker`.
 */
export const LIBROS_LEIDOS_BOARD_CONFIG: ProjectBoardConfig = {
  projectId: 'PVT_kwHOCe4gqc4BrdLG',
  statusFieldId: 'PVTSSF_lAHOCe4gqc4BrdLGzhpv1bI',
  options: {
    backlog: 'ff5e3c08',
    ready: 'fc42ffad',
    inProgress: '6fd7fc51',
    inReview: 'a5f0b94c',
    inDevQa: 'beabd43b',
    done: 'cbf60025',
  },
};

/**
 * Configuration options for `GitHubPromotionFinalizerAdapter`.
 */
export interface GitHubPromotionFinalizerOptions {
  readonly issueToken?: string;
  readonly skipLabel?: boolean;
  readonly projectToken?: string;
  readonly boardConfig?: ProjectBoardConfig;
  readonly qaApprovedLabel?: string;
  readonly apiBaseUrl?: string;
  readonly fetchFn?: HttpFetchFn;
}

interface GraphQLErrorPayload {
  readonly type?: string;
  readonly path?: readonly (string | number)[];
  readonly message?: string;
}

interface LookupIssueGraphQLResponse {
  readonly data?: {
    readonly repository?: {
      readonly issue?: {
        readonly id?: string;
        readonly projectItems?: {
          readonly nodes?: readonly {
            readonly id: string;
            readonly project?: { readonly id: string };
            readonly fieldValueByName?: {
              readonly optionId?: string;
            } | null;
          }[];
        };
      } | null;
    } | null;
  };
  readonly errors?: readonly GraphQLErrorPayload[];
}

interface AddItemGraphQLResponse {
  readonly data?: {
    readonly addProjectV2ItemById?: {
      readonly item?: { readonly id: string };
    };
  };
  readonly errors?: readonly GraphQLErrorPayload[];
}

interface UpdateStatusGraphQLResponse {
  readonly errors?: readonly GraphQLErrorPayload[];
}

const DEFAULT_API_BASE_URL = 'https://api.github.com';
const DEFAULT_QA_APPROVED_LABEL = 'qa:approved';
const REPO_NAME_REGEX = /^[^/\s]+\/[^/\s]+$/;

const LOOKUP_ISSUE_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    issue(number:$number){
      id
      projectItems(first:10){
        nodes{
          id
          project{id number}
          fieldValueByName(name:"Status"){
            ... on ProjectV2ItemFieldSingleSelectValue{optionId name}
          }
        }
      }
    }
  }
}`;

const ADD_ITEM_MUTATION = `mutation($p:ID!,$c:ID!){
  addProjectV2ItemById(input:{projectId:$p,contentId:$c}){
    item{id}
  }
}`;

const SET_STATUS_MUTATION = `mutation($p:ID!,$i:ID!,$f:ID!,$o:String!){
  updateProjectV2ItemFieldValue(input:{
    projectId:$p,
    itemId:$i,
    fieldId:$f,
    value:{singleSelectOptionId:$o}
  }){
    projectV2Item{id}
  }
}`;

function rankStatusOption(
  optionId: string,
  options: ProjectBoardStatusOptions
): number | 'unknown' {
  switch (optionId) {
    case '':
      return -1;
    case options.backlog:
      return 0;
    case options.ready:
      return 1;
    case options.inProgress:
      return 2;
    case options.inReview:
      return 3;
    case options.inDevQa:
      return 4;
    case options.done:
      return 5;
    default:
      return 'unknown';
  }
}

function isOnlyIssueNotFoundError(errors: readonly GraphQLErrorPayload[]): boolean {
  if (errors.length === 0) {
    return false;
  }
  return errors.every(
    (err) =>
      err.type === 'NOT_FOUND' &&
      Array.isArray(err.path) &&
      err.path.length === 2 &&
      err.path[0] === 'repository' &&
      err.path[1] === 'issue'
  );
}

/**
 * Post-promotion GitHub adapter implementing `PromotionFinalizerPort`.
 * Applies `qa:approved` to promoted issues and monotonically moves their
 * Project v2 cards to `Done` without ever moving cards backwards.
 */
export class GitHubPromotionFinalizerAdapter implements PromotionFinalizerPort {
  private readonly issueToken?: string;
  private readonly skipLabel: boolean;
  private readonly projectToken?: string;
  private readonly boardConfig?: ProjectBoardConfig;
  private readonly qaApprovedLabel: string;
  private readonly apiBaseUrl: string;
  private readonly fetchFn: HttpFetchFn;

  constructor(options: GitHubPromotionFinalizerOptions) {
    this.skipLabel = options.skipLabel === true;
    if (!this.skipLabel && (!options.issueToken || options.issueToken.trim().length === 0)) {
      throw new Error(
        'GitHubPromotionFinalizerAdapter requires a non-empty issueToken unless skipLabel is true.'
      );
    }
    if (options.issueToken !== undefined && options.issueToken.trim().length > 0) {
      this.issueToken = options.issueToken;
    }
    if (options.projectToken !== undefined && options.projectToken.trim().length > 0) {
      this.projectToken = options.projectToken;
    }
    if (options.boardConfig !== undefined) {
      this.boardConfig = options.boardConfig;
    }
    this.qaApprovedLabel = options.qaApprovedLabel ?? DEFAULT_QA_APPROVED_LABEL;
    this.apiBaseUrl = (options.apiBaseUrl ?? DEFAULT_API_BASE_URL).replace(/\/+$/, '');
    this.fetchFn =
      options.fetchFn ??
      ((url, init) => globalThis.fetch(url, init) as Promise<HttpResponseLike>);
  }

  async finalizeStagingPromotion(
    request: FinalizePromotionRequest
  ): Promise<readonly TicketPromotionOutcome[]> {
    if (!REPO_NAME_REGEX.test(request.repository)) {
      throw new Error(`Invalid repository format (expected owner/name): ${request.repository}`);
    }

    const uniqueIssueNumbers = Array.from(new Set(request.ticketNumbers)).filter(
      (num) => Number.isInteger(num) && num > 0
    );

    const outcomes: TicketPromotionOutcome[] = [];
    for (const issueNumber of uniqueIssueNumbers) {
      let labelAdded = false;
      if (!this.skipLabel) {
        const labelOutcome = await this.addQaApprovedLabel(request.repository, issueNumber);
        if (labelOutcome === 'not_found') {
          outcomes.push({
            issueNumber,
            labelAdded: false,
            boardTransition: 'noop_not_an_issue',
          });
          continue;
        }
        labelAdded = true;
      }

      const boardTransition = await this.advanceBoardCardToDone(
        request.repository,
        issueNumber
      );

      outcomes.push({
        issueNumber,
        labelAdded,
        boardTransition,
      });
    }

    return outcomes;
  }

  private async addQaApprovedLabel(
    repository: string,
    issueNumber: number
  ): Promise<'added' | 'not_found'> {
    if (!this.issueToken) {
      throw new Error('Missing issueToken while attempting to label issue.');
    }
    const response = await this.restRequest(
      'POST',
      `/repos/${repository}/issues/${issueNumber}/labels`,
      this.issueToken,
      { labels: [this.qaApprovedLabel] }
    );

    if (response.status === 404) {
      return 'not_found';
    }
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        `GitHub API request failed (${response.status} ${response.statusText}) while labeling issue #${issueNumber}.`
      );
    }
    return 'added';
  }

  private async advanceBoardCardToDone(
    repository: string,
    issueNumber: number
  ): Promise<BoardTransitionOutcome> {
    if (!this.projectToken || !this.boardConfig) {
      return 'skipped_no_board_config';
    }

    const [owner, name] = repository.split('/') as [string, string];
    const lookup = await this.graphql<LookupIssueGraphQLResponse>(
      LOOKUP_ISSUE_QUERY,
      { owner, name, number: issueNumber },
      this.projectToken
    );

    if (lookup.errors && lookup.errors.length > 0) {
      if (isOnlyIssueNotFoundError(lookup.errors)) {
        return 'noop_not_an_issue';
      }
      throw new Error(
        `GitHub GraphQL lookup failed for issue #${issueNumber}: ${lookup.errors.map((e) => e.message ?? 'unknown').join('; ')}`
      );
    }

    const issueNode = lookup.data?.repository?.issue;
    const contentId = issueNode?.id;
    if (!contentId) {
      return 'noop_not_an_issue';
    }

    const matchedItem = issueNode.projectItems?.nodes?.find(
      (node) => node.project?.id === this.boardConfig?.projectId
    );
    let itemId = matchedItem?.id ?? '';
    const currentOptionId = matchedItem?.fieldValueByName?.optionId ?? '';

    const currentRank = rankStatusOption(currentOptionId, this.boardConfig.options);
    if (currentRank === 'unknown') {
      return 'noop_unknown_status';
    }

    const targetRank = rankStatusOption(this.boardConfig.options.done, this.boardConfig.options);
    if (targetRank === 'unknown' || currentRank >= targetRank) {
      return 'noop_already_at_or_ahead';
    }

    if (!itemId) {
      const added = await this.graphql<AddItemGraphQLResponse>(
        ADD_ITEM_MUTATION,
        { p: this.boardConfig.projectId, c: contentId },
        this.projectToken
      );
      if (added.errors && added.errors.length > 0) {
        throw new Error(
          `Failed to add issue #${issueNumber} to project board: ${added.errors.map((e) => e.message ?? 'unknown').join('; ')}`
        );
      }
      itemId = added.data?.addProjectV2ItemById?.item?.id ?? '';
      if (!itemId) {
        throw new Error(`Project board item ID missing after adding issue #${issueNumber}.`);
      }
    }

    const updated = await this.graphql<UpdateStatusGraphQLResponse>(
      SET_STATUS_MUTATION,
      {
        p: this.boardConfig.projectId,
        i: itemId,
        f: this.boardConfig.statusFieldId,
        o: this.boardConfig.options.done,
      },
      this.projectToken
    );

    if (updated.errors && updated.errors.length > 0) {
      throw new Error(
        `Failed to update project status for issue #${issueNumber}: ${updated.errors.map((e) => e.message ?? 'unknown').join('; ')}`
      );
    }

    return 'moved';
  }

  private async restRequest(
    method: 'POST',
    apiPath: string,
    token: string,
    jsonBody: unknown
  ): Promise<HttpResponseLike> {
    return this.fetchFn(`${this.apiBaseUrl}${apiPath}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'ai-pr-gatekeeper',
      },
      body: JSON.stringify(jsonBody),
    });
  }

  private async graphql<T>(
    query: string,
    variables: Record<string, unknown>,
    token: string
  ): Promise<T> {
    const response = await this.fetchFn(`${this.apiBaseUrl}/graphql`, {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'ai-pr-gatekeeper',
      },
      body: JSON.stringify({ query, variables }),
    });

    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        `GitHub GraphQL request failed (${response.status} ${response.statusText}).`
      );
    }

    return (await response.json()) as T;
  }
}
