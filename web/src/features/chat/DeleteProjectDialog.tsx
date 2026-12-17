import { useEffect, useState } from 'react'
import { AlertTriangle, CheckCircle2, FolderOpen } from 'lucide-react'
import type { ProjectView } from '../../data/types'
import { useT } from '../../lib/i18n'
import { Button, Overlay } from '../../ui'

export interface DeleteProjectDialogProps {
  open: boolean
  project: ProjectView | null
  childSessionCount?: number
  busy?: boolean
  onConfirm: (opts: { deleteSessions: boolean }) => void | Promise<void>
  onClose: () => void
}

/**
 * Secondary confirmation modal for permanently deleting a project.
 * Explicitly separates what will be deleted (Hub project record, managed Keeper Bot if enabled,
 * optionally child sessions) from what is guaranteed to remain intact (local workspace code & Vault docs).
 */
export function DeleteProjectDialog({
  open,
  project,
  childSessionCount = 0,
  busy = false,
  onConfirm,
  onClose,
}: DeleteProjectDialogProps) {
  const t = useT()
  const [deleteSessions, setDeleteSessions] = useState(false)

  useEffect(() => {
    setDeleteSessions(false)
  }, [open, project?.id])

  if (!project) return null

  const hasManagedBot = Boolean(project.hasBot || project.botAgentId)
  const canDeleteChildSessions = project.status !== 'archived' && childSessionCount > 0

  return (
    <Overlay
      open={open}
      onClose={() => { if (!busy) onClose() }}
      title={t('projects.delete.title', { name: project.name })}
      compact
    >
      <div className="prj-delete-dialog" data-testid="delete-project-dialog">
        <p className="confirm-body prj-delete-lead">
          {t('projects.delete.lead', { name: project.name })}
        </p>

        <div className="prj-delete-box is-danger">
          <div className="prj-delete-box-head">
            <AlertTriangle size={14} aria-hidden />
            <span>{t('projects.delete.willRemoveTitle')}</span>
          </div>
          <ul className="prj-delete-list">
            <li>{t('projects.delete.willRemoveConfig')}</li>
            {hasManagedBot && <li>{t('projects.delete.willRemoveBot')}</li>}
          </ul>
        </div>

        <div className="prj-delete-box is-safe">
          <div className="prj-delete-box-head">
            <CheckCircle2 size={14} aria-hidden />
            <span>{t('projects.delete.willKeepTitle')}</span>
          </div>
          <ul className="prj-delete-list">
            <li>
              <span>{t('projects.delete.willKeepCode')}</span>
              {project.rootPath && (
                <code className="prj-delete-path" title={project.rootPath}>
                  <FolderOpen size={11} aria-hidden />
                  <span>{project.rootPath}</span>
                </code>
              )}
            </li>
            <li>{t('projects.delete.willKeepDocs')}</li>
            {!canDeleteChildSessions && project.status !== 'archived' && (
              <li>{t('projects.delete.willKeepSessionsDefault')}</li>
            )}
          </ul>
        </div>

        {canDeleteChildSessions && (
          <label className="prj-delete-opt" data-testid="delete-project-sessions-option">
            <input
              type="checkbox"
              checked={deleteSessions}
              disabled={busy}
              data-testid="delete-project-sessions-checkbox"
              onChange={(e) => setDeleteSessions(e.target.checked)}
            />
            <span>{t('projects.delete.deleteSessionsOption', { n: childSessionCount })}</span>
          </label>
        )}

        <div className="confirm-actions">
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            type="button"
            variant="danger"
            disabled={busy}
            data-testid="delete-project-confirm"
            data-autofocus
            onClick={() => void onConfirm({ deleteSessions: canDeleteChildSessions && deleteSessions })}
          >
            {busy ? t('projects.delete.deleting') : t('projects.delete.confirm')}
          </Button>
        </div>
      </div>
    </Overlay>
  )
}
