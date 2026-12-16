import type { GitMergeChoice, GitMergeConflict } from '../lib/api';

export type PreviewState =
  | {
      status: 'decrypted';
      password: string;
      notes: string;
      signature: 'valid' | 'unsigned';
    }
  | { status: 'error'; message: string };

export type ConflictPreviews = Record<
  string,
  Partial<Record<'local' | 'remote', PreviewState>>
>;

const REASON_LABELS: Record<string, string> = {
  both_modified: 'Changed on both sides',
  both_added: 'Added on both sides',
  local_deleted_remote_modified: 'Deleted here, modified in Git',
  local_modified_remote_deleted: 'Modified here, deleted in Git',
};

export function conflictReasonLabel(reason: string): string {
  return REASON_LABELS[reason] || reason.replace(/_/g, ' ');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

interface Props {
  conflicts: GitMergeConflict[];
  choices: Record<string, GitMergeChoice>;
  previews: ConflictPreviews;
  autoMerged: number;
  remoteCommit: string;
  applying: boolean;
  onChoose: (path: string, choice: GitMergeChoice) => void;
  onShowContent: (path: string, side: 'local' | 'remote') => void;
  onHideContent: (path: string, side: 'local' | 'remote') => void;
  onApply: () => void;
  onCancel: () => void;
}

export function GitMergeConflicts({
  conflicts,
  choices,
  previews,
  autoMerged,
  remoteCommit,
  applying,
  onChoose,
  onShowContent,
  onHideContent,
  onApply,
  onCancel,
}: Props) {
  const remaining = conflicts.filter((c) => !choices[c.path]).length;

  return (
    <div class="git-merge-conflicts" data-testid="git-merge-conflicts">
      <div class="notice notice-warning git-merge-summary" role="status">
        <div>
          <strong>
            {conflicts.length} conflict{conflicts.length === 1 ? '' : 's'} need
            {conflicts.length === 1 ? 's' : ''} your choice
          </strong>
          <p class="git-merge-summary-text">
            {autoMerged > 0
              ? `${autoMerged} other change${autoMerged === 1 ? '' : 's'} from Git ${
                  autoMerged === 1 ? 'was' : 'were'
                } merged automatically. `
              : ''}
            Choose which version to keep for each conflicting entry. Nothing is
            written until every conflict has a choice.
            {remoteCommit ? ` Git remote: ${remoteCommit.slice(0, 7)}.` : ''}
          </p>
        </div>
      </div>

      <div class="git-merge-list">
        {conflicts.map((conflict, index) => {
          const choice = choices[conflict.path];
          const sidePreview = (side: 'local' | 'remote') =>
            previews[conflict.path]?.[side];

          const renderSide = (side: 'local' | 'remote') => {
            const data = side === 'local' ? conflict.local : conflict.remote;
            const preview = sidePreview(side);
            const sideClass = `git-merge-side ${
              choice === side ? 'selected' : ''
            } ${data ? '' : 'deleted'}`;

            return (
              <div
                class={sideClass}
                data-testid={`merge-side-${side}-${index}`}
              >
                <div class="git-merge-side-head">
                  <span class="git-merge-side-label">
                    {side === 'local'
                      ? 'LOCAL · This server'
                      : 'REMOTE · Git remote'}
                  </span>
                </div>

                {!data ? (
                  <p class="git-merge-deleted">
                    {side === 'local'
                      ? 'Deleted on this server'
                      : 'Deleted in the Git remote'}
                  </p>
                ) : (
                  <>
                    <div class="git-merge-meta">
                      <span>{formatBytes(data.size)}</span>
                      {side === 'local' && data.updated_at ? (
                        <span>Updated {formatTimestamp(data.updated_at)}</span>
                      ) : null}
                      {side === 'remote' && remoteCommit ? (
                        <span>Commit {remoteCommit.slice(0, 7)}</span>
                      ) : null}
                    </div>

                    {preview?.status === 'decrypted' ? (
                      <div
                        class="git-merge-preview"
                        data-testid={`merge-content-${side}-${index}`}
                      >
                        <div class="git-merge-field">
                          <span class="git-merge-field-label">Password</span>
                          <code class="git-merge-password">
                            {preview.password || '(empty)'}
                          </code>
                        </div>
                        <div class="git-merge-field">
                          <span class="git-merge-field-label">Notes</span>
                          <div class="git-merge-notes">
                            {preview.notes || '(none)'}
                          </div>
                        </div>
                        {preview.signature === 'unsigned' ? (
                          <span class="git-merge-badge">Unsigned</span>
                        ) : null}
                        <button
                          class="btn btn-ghost btn-sm"
                          onClick={() =>
                            onHideContent(conflict.path, side)
                          }
                          data-testid={`merge-hide-${side}-${index}`}
                        >
                          Hide content
                        </button>
                      </div>
                    ) : preview?.status === 'error' ? (
                      <div class="git-merge-preview-error">
                        <p class="error-msg">{preview.message}</p>
                        <button
                          class="btn btn-sm"
                          onClick={() =>
                            onShowContent(conflict.path, side)
                          }
                          data-testid={`merge-preview-${side}-${index}`}
                        >
                          Show content
                        </button>
                      </div>
                    ) : (
                      <button
                        class="btn btn-sm"
                        onClick={() => onShowContent(conflict.path, side)}
                        data-testid={`merge-preview-${side}-${index}`}
                      >
                        🔓 Show content
                      </button>
                    )}
                  </>
                )}
              </div>
            );
          };

          return (
            <section
              key={conflict.path}
              class="git-merge-card"
              data-testid={`merge-conflict-${index}`}
            >
              <div class="git-merge-card-head">
                <code class="git-merge-path" data-testid={`merge-path-${index}`}>
                  {conflict.path}
                </code>
                <span class="git-merge-reason">
                  {conflictReasonLabel(conflict.reason)}
                </span>
              </div>

              <div class="git-merge-sides">
                {renderSide('local')}
                {renderSide('remote')}
              </div>

              <div
                class="git-merge-choice-row"
                role="radiogroup"
                aria-label={`Keep which version of ${conflict.path}`}
              >
                <label
                  class={`git-merge-choice ${
                    choice === 'local' ? 'selected' : ''
                  }`}
                >
                  <input
                    type="radio"
                    name={`merge-choice-${index}`}
                    value="local"
                    checked={choice === 'local'}
                    onChange={() => onChoose(conflict.path, 'local')}
                    data-testid={`merge-choice-local-${index}`}
                  />
                  <span>
                    Keep local
                    {conflict.local ? '' : ' (delete)'}
                  </span>
                </label>
                <label
                  class={`git-merge-choice ${
                    choice === 'remote' ? 'selected' : ''
                  }`}
                >
                  <input
                    type="radio"
                    name={`merge-choice-${index}`}
                    value="remote"
                    checked={choice === 'remote'}
                    onChange={() => onChoose(conflict.path, 'remote')}
                    data-testid={`merge-choice-remote-${index}`}
                  />
                  <span>
                    Keep remote
                    {conflict.remote ? '' : ' (delete)'}
                  </span>
                </label>
              </div>
            </section>
          );
        })}
      </div>

      <div class="git-merge-actions">
        <div class="git-merge-progress" aria-live="polite">
          {remaining > 0
            ? `${remaining} of ${conflicts.length} conflict${
                conflicts.length === 1 ? '' : 's'
              } still need a choice`
            : 'All conflicts resolved'}
        </div>
        <div class="git-merge-buttons">
          <button
            class="btn btn-ghost"
            onClick={onCancel}
            disabled={applying}
            data-testid="merge-cancel-btn"
          >
            Cancel
          </button>
          <button
            class="btn btn-primary"
            onClick={onApply}
            disabled={applying || remaining > 0}
            data-testid="merge-apply-btn"
          >
            {applying ? (
              <>
                <span class="spinner" /> Applying...
              </>
            ) : (
              'Apply merge'
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
