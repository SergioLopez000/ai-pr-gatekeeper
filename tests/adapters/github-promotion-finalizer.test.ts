import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type {
  HttpFetchFn,
  HttpResponseLike,
} from '../../src/adapters/github/github-pr-context.adapter.js';
import {
  GitHubPromotionFinalizerAdapter,
  LIBROS_LEIDOS_BOARD_CONFIG,
} from '../../src/adapters/github/github-promotion-finalizer.adapter.js';

function jsonResponse(body: unknown, status = 200): HttpResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async json() {
      return body;
    },
  };
}

describe('GitHubPromotionFinalizerAdapter', () => {
  it('applies qa:approved label and advances Libros Leidos card from In dev (QA) to Done', async () => {
    const labelRequests: { url: string; body: string }[] = [];
    const graphqlCalls: { query: string; variables: Record<string, unknown> }[] = [];

    const fetchFn: HttpFetchFn = async (url, init) => {
      if (url.endsWith('/repos/SergioLopez000/android-book-tracker/issues/9/labels')) {
        labelRequests.push({ url, body: init?.body ?? '' });
        return jsonResponse([{ name: 'qa:approved' }]);
      }

      if (url.endsWith('/graphql')) {
        const parsed = JSON.parse(init?.body ?? '{}') as {
          query: string;
          variables: Record<string, unknown>;
        };
        graphqlCalls.push(parsed);

        if (parsed.query.includes('repository(owner:$owner,name:$name)')) {
          return jsonResponse({
            data: {
              repository: {
                issue: {
                  id: 'ISSUE_NODE_9',
                  projectItems: {
                    nodes: [
                      {
                        id: 'PVTI_9',
                        project: { id: LIBROS_LEIDOS_BOARD_CONFIG.projectId },
                        fieldValueByName: {
                          optionId: LIBROS_LEIDOS_BOARD_CONFIG.options.inDevQa,
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }

        if (parsed.query.includes('updateProjectV2ItemFieldValue')) {
          return jsonResponse({
            data: {
              updateProjectV2ItemFieldValue: {
                projectV2Item: { id: 'PVTI_9' },
              },
            },
          });
        }
      }

      return jsonResponse({}, 404);
    };

    const finalizer = new GitHubPromotionFinalizerAdapter({
      issueToken: 'ghs_issue_token',
      projectToken: 'ghp_project_token',
      boardConfig: LIBROS_LEIDOS_BOARD_CONFIG,
      fetchFn,
    });

    const outcomes = await finalizer.finalizeStagingPromotion({
      repository: 'SergioLopez000/android-book-tracker',
      headSha: 'sha-dev-9',
      ticketNumbers: [9],
    });

    assert.deepEqual(outcomes, [
      {
        issueNumber: 9,
        labelAdded: true,
        boardTransition: 'moved',
      },
    ]);
    assert.equal(labelRequests.length, 1);
    assert.deepEqual(JSON.parse(labelRequests[0]?.body ?? '{}'), {
      labels: ['qa:approved'],
    });
    assert.equal(graphqlCalls.length, 2);
    assert.equal(
      graphqlCalls[1]?.variables.o,
      LIBROS_LEIDOS_BOARD_CONFIG.options.done
    );
  });

  it('never updates board when card is already Done or has unknown status option', async () => {
    let updateMutationCalled = false;

    const fetchFn: HttpFetchFn = async (url, init) => {
      if (url.includes('/labels')) {
        return jsonResponse([{ name: 'qa:approved' }]);
      }

      if (url.endsWith('/graphql')) {
        const parsed = JSON.parse(init?.body ?? '{}') as {
          query: string;
          variables: { number?: number };
        };

        if (parsed.query.includes('updateProjectV2ItemFieldValue')) {
          updateMutationCalled = true;
          return jsonResponse({});
        }

        if (parsed.variables.number === 10) {
          return jsonResponse({
            data: {
              repository: {
                issue: {
                  id: 'ISSUE_NODE_10',
                  projectItems: {
                    nodes: [
                      {
                        id: 'PVTI_10',
                        project: { id: LIBROS_LEIDOS_BOARD_CONFIG.projectId },
                        fieldValueByName: {
                          optionId: LIBROS_LEIDOS_BOARD_CONFIG.options.done,
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }

        return jsonResponse({
          data: {
            repository: {
              issue: {
                id: 'ISSUE_NODE_11',
                projectItems: {
                  nodes: [
                    {
                      id: 'PVTI_11',
                      project: { id: LIBROS_LEIDOS_BOARD_CONFIG.projectId },
                      fieldValueByName: { optionId: 'unrecognized_opt' },
                    },
                  ],
                },
              },
            },
          },
        });
      }

      return jsonResponse({}, 404);
    };

    const finalizer = new GitHubPromotionFinalizerAdapter({
      issueToken: 'ghs_issue_token',
      projectToken: 'ghp_project_token',
      boardConfig: LIBROS_LEIDOS_BOARD_CONFIG,
      fetchFn,
    });

    const outcomes = await finalizer.finalizeStagingPromotion({
      repository: 'SergioLopez000/android-book-tracker',
      headSha: 'sha-dev-10',
      ticketNumbers: [10, 11],
    });

    assert.deepEqual(outcomes, [
      { issueNumber: 10, labelAdded: true, boardTransition: 'noop_already_at_or_ahead' },
      { issueNumber: 11, labelAdded: true, boardTransition: 'noop_unknown_status' },
    ]);
    assert.equal(updateMutationCalled, false);
  });

  it('adds missing issue card to Project #2 before advancing status to Done', async () => {
    const mutationOrder: string[] = [];

    const fetchFn: HttpFetchFn = async (url, init) => {
      if (url.includes('/labels')) {
        return jsonResponse([{ name: 'qa:approved' }]);
      }

      if (url.endsWith('/graphql')) {
        const parsed = JSON.parse(init?.body ?? '{}') as {
          query: string;
          variables: Record<string, unknown>;
        };

        if (parsed.query.includes('repository(owner:$owner,name:$name)')) {
          return jsonResponse({
            data: {
              repository: {
                issue: {
                  id: 'ISSUE_NODE_17',
                  projectItems: { nodes: [] },
                },
              },
            },
          });
        }

        if (parsed.query.includes('addProjectV2ItemById')) {
          mutationOrder.push('add');
          return jsonResponse({
            data: {
              addProjectV2ItemById: {
                item: { id: 'PVTI_NEW_17' },
              },
            },
          });
        }

        if (parsed.query.includes('updateProjectV2ItemFieldValue')) {
          mutationOrder.push('update');
          assert.equal(parsed.variables.i, 'PVTI_NEW_17');
          assert.equal(parsed.variables.o, LIBROS_LEIDOS_BOARD_CONFIG.options.done);
          return jsonResponse({
            data: {
              updateProjectV2ItemFieldValue: {
                projectV2Item: { id: 'PVTI_NEW_17' },
              },
            },
          });
        }
      }

      return jsonResponse({}, 404);
    };

    const finalizer = new GitHubPromotionFinalizerAdapter({
      issueToken: 'ghs_issue_token',
      projectToken: 'ghp_project_token',
      boardConfig: LIBROS_LEIDOS_BOARD_CONFIG,
      fetchFn,
    });

    const outcomes = await finalizer.finalizeStagingPromotion({
      repository: 'SergioLopez000/android-book-tracker',
      headSha: 'sha-dev-17',
      ticketNumbers: [17],
    });

    assert.deepEqual(mutationOrder, ['add', 'update']);
    assert.deepEqual(outcomes, [
      { issueNumber: 17, labelAdded: true, boardTransition: 'moved' },
    ]);
  });

  it('supports skipLabel mode with projectToken alone and without calling REST /labels', async () => {
    let labelEndpointCalled = false;

    const fetchFn: HttpFetchFn = async (url, init) => {
      if (url.includes('/labels')) {
        labelEndpointCalled = true;
        return jsonResponse({});
      }

      if (url.endsWith('/graphql')) {
        const parsed = JSON.parse(init?.body ?? '{}') as {
          query: string;
          variables: Record<string, unknown>;
        };

        if (parsed.query.includes('repository(owner:$owner,name:$name)')) {
          return jsonResponse({
            data: {
              repository: {
                issue: {
                  id: 'ISSUE_NODE_18',
                  projectItems: {
                    nodes: [
                      {
                        id: 'PVTI_18',
                        project: { id: LIBROS_LEIDOS_BOARD_CONFIG.projectId },
                        fieldValueByName: {
                          optionId: LIBROS_LEIDOS_BOARD_CONFIG.options.inDevQa,
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }

        if (parsed.query.includes('updateProjectV2ItemFieldValue')) {
          assert.equal(parsed.variables.o, LIBROS_LEIDOS_BOARD_CONFIG.options.done);
          return jsonResponse({
            data: {
              updateProjectV2ItemFieldValue: {
                projectV2Item: { id: 'PVTI_18' },
              },
            },
          });
        }
      }

      return jsonResponse({}, 404);
    };

    const finalizer = new GitHubPromotionFinalizerAdapter({
      skipLabel: true,
      projectToken: 'ghp_project_token',
      boardConfig: LIBROS_LEIDOS_BOARD_CONFIG,
      fetchFn,
    });

    const outcomes = await finalizer.finalizeStagingPromotion({
      repository: 'SergioLopez000/android-book-tracker',
      headSha: 'sha-dev-18',
      ticketNumbers: [18],
    });

    assert.equal(labelEndpointCalled, false);
    assert.deepEqual(outcomes, [
      { issueNumber: 18, labelAdded: false, boardTransition: 'moved' },
    ]);
  });
});
