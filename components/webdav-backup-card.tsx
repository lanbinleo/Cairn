'use client'

import { invoke } from '@tauri-apps/api/core'
import { useEffect, useState } from 'react'

import { useConfirm } from '@/components/confirm-dialog-provider'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { toast } from '@/components/ui/sonner'
import { Switch } from '@/components/ui/switch'
import { drainBackgroundWrites } from '@/lib/local-db'

interface BackupItem {
  id: string
  kind: 'daily' | 'manual'
  day: string
  uploadedAt: number | null
}

interface Settings {
  endpoint: string
  username: string
  configured: boolean
  automatic: boolean
  direct: boolean
  status: {
    checkedAt: number | null
    message: string | null
    error: string | null
  }
}

interface UploadOutcome {
  backup: BackupItem
  cleanupError: string | null
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })

function backupLabel(item: BackupItem) {
  return item.kind === 'daily'
    ? `${item.day}（UTC） · 每日备份`
    : `${timeFormat.format(item.uploadedAt ?? 0)} · 手动备份`
}

export function WebDavBackupCard() {
  const confirm = useConfirm()
  const [settings, setSettings] = useState<Settings>()
  const [endpoint, setEndpoint] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [automatic, setAutomatic] = useState(false)
  const [direct, setDirect] = useState(false)
  const [backups, setBackups] = useState<BackupItem[]>()
  const [busy, setBusy] = useState('')
  const [formError, setFormError] = useState('')
  const [listError, setListError] = useState('')

  useEffect(() => {
    let mounted = true
    void invoke<Settings>('get_webdav_settings').then((saved) => {
      if (!mounted) return
      setSettings(saved)
      setEndpoint(saved.endpoint)
      setUsername(saved.username)
      setAutomatic(saved.automatic)
      setDirect(saved.direct)
      if (saved.configured) {
        return invoke<BackupItem[]>('list_webdav_backups').then((items) => {
          if (mounted) setBackups(items)
        }).catch((error) => { if (mounted) setListError(String(error)) })
      }
    }).catch((error) => { if (mounted) setFormError(String(error)) })

    const timer = window.setInterval(() => {
      void invoke<Settings>('get_webdav_settings')
        .then((saved) => { if (mounted) setSettings(saved) })
        .catch(() => undefined)
    }, 30_000)
    return () => {
      mounted = false
      window.clearInterval(timer)
    }
  }, [])

  async function fetchBackups() {
    setListError('')
    try {
      setBackups(await invoke<BackupItem[]>('list_webdav_backups'))
    } catch (error) {
      setListError(String(error))
    }
  }

  async function save() {
    setBusy('正在连接 WebDAV…')
    setFormError('')
    try {
      const saved = await invoke<Settings>('save_webdav_settings', {
        input: { endpoint, username, password, automatic, direct },
      })
      setSettings(saved)
      setEndpoint(saved.endpoint)
      setUsername(saved.username)
      setPassword('')
      setBackups(undefined)
      toast.success('已保存 WebDAV 设置')
      await fetchBackups()
    } catch (error) {
      setFormError(String(error))
    } finally {
      setBusy('')
    }
  }

  async function refresh() {
    setBusy('正在刷新备份…')
    try {
      await fetchBackups()
    } finally {
      setBusy('')
    }
  }

  async function upload() {
    setBusy('正在上传完整备份…')
    try {
      await drainBackgroundWrites()
      const result = await invoke<UploadOutcome>('upload_webdav_backup')
      if (result.cleanupError) {
        toast.warning('已上传完整备份，旧备份清理失败', { description: result.cleanupError })
      } else {
        toast.success('已上传完整备份')
      }
      setBackups((previous) => [result.backup, ...(previous ?? []).filter((item) => item.id !== result.backup.id)])
      await fetchBackups()
    } catch (error) {
      toast.error('上传备份失败', { description: String(error) })
    } finally {
      setBusy('')
    }
  }

  async function restore(item: BackupItem) {
    setBusy('正在准备恢复…')
    try {
      const accepted = await confirm({
        title: '用此云端备份替换本机数据？',
        description: `${backupLabel(item)}。恢复会替换本机数据，当前数据会先备份到本机。`,
        confirmText: '恢复并替换',
        destructive: true,
      })
      if (!accepted) return
      setBusy('正在下载并校验备份…')
      await drainBackgroundWrites()
      await invoke('restore_webdav_backup', { id: item.id })
      toast.success('已恢复云端备份')
    } catch (error) {
      toast.error('恢复备份失败', { description: String(error) })
    } finally {
      setBusy('')
    }
  }

  const status = settings?.status
  const usingSavedSettings = settings?.configured && endpoint === settings.endpoint
    && username === settings.username && !password && automatic === settings.automatic && direct === settings.direct

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">WebDAV 备份</CardTitle>
        <CardDescription>将完整备份上传到 WebDAV，在另一台设备选择备份恢复。</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void save() }}>
          <div className="grid gap-2">
            <Label htmlFor="webdav-endpoint">WebDAV 地址</Label>
            <Input id="webdav-endpoint" type="url" autoComplete="url" placeholder="https://example.com/dav/"
              required disabled={!!busy} value={endpoint} onChange={(event) => setEndpoint(event.target.value)} />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-2">
              <Label htmlFor="webdav-username">账号</Label>
              <Input id="webdav-username" autoComplete="username" required disabled={!!busy}
                value={username} onChange={(event) => setUsername(event.target.value)} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="webdav-password">密码</Label>
              <Input id="webdav-password" type="password" autoComplete="new-password" disabled={!!busy}
                placeholder={settings?.configured ? '留空使用已保存的密码' : undefined}
                value={password} onChange={(event) => setPassword(event.target.value)} />
            </div>
          </div>
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="webdav-direct">直连 WebDAV</Label>
            <Switch id="webdav-direct" checked={direct} onCheckedChange={setDirect} disabled={!!busy} />
          </div>
          <div className="flex items-center justify-between gap-3">
            <div className="space-y-1">
              <Label htmlFor="webdav-automatic">每日自动备份</Label>
              <p className="text-xs text-muted-foreground">Cairn 运行时上传，保留最近 5 份每日备份。</p>
            </div>
            <Switch id="webdav-automatic" checked={automatic} onCheckedChange={setAutomatic} disabled={!!busy} />
          </div>
          {formError && <p role="alert" className="text-sm text-destructive">{formError}</p>}
          <Button type="submit" disabled={!!busy || !!usingSavedSettings}>保存设置</Button>
        </form>

        {settings?.configured && (
          <div className="space-y-3 border-t pt-4">
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" disabled={!!busy || !usingSavedSettings} onClick={() => void upload()}>
                上传完整备份
              </Button>
              <Button variant="outline" disabled={!!busy || !usingSavedSettings} onClick={() => void refresh()}>
                刷新备份列表
              </Button>
            </div>
            {settings.automatic && status?.checkedAt != null && (
              <p className={status.error ? 'text-sm text-destructive' : 'text-sm text-muted-foreground'}>
                {timeFormat.format(status.checkedAt)} · {status.error ?? status.message}
              </p>
            )}
            {busy && <p role="status" className="text-sm text-muted-foreground">{busy}</p>}
            {listError && <p role="alert" className="text-sm text-destructive">{listError}</p>}
            {backups?.length === 0 && <p className="text-sm text-muted-foreground">云端暂无备份</p>}
            {!!backups?.length && (
              <ul className="max-h-72 divide-y overflow-y-auto">
                {backups.map((item) => (
                  <li key={item.id} className="flex items-center justify-between gap-2 py-2 text-sm">
                    <span>{backupLabel(item)}</span>
                    <Button size="sm" variant="ghost" disabled={!!busy || !usingSavedSettings}
                      onClick={() => void restore(item)}>恢复</Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {!settings?.configured && busy && <p role="status" className="text-sm text-muted-foreground">{busy}</p>}
      </CardContent>
    </Card>
  )
}
