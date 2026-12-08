'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRightLeft, ChevronDown, ChevronRight, MoreHorizontal, Pencil, SpellCheck, Split, Sparkles, Trash2, WandSparkles } from 'lucide-react'

import { CaseCardAnalysisView, EditableHighlightedCaseCardText, HighlightedCaseCardText } from '@/components/case-card-analysis'
import { CaseCardCorrectionDialog, type CaseCardProofreadDraft } from '@/components/case-card-correction-dialog'
import { useConfirm } from '@/components/confirm-dialog-provider'
import { RelativeTime } from '@/components/relative-time'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from '@/components/ui/sonner'
import { Textarea } from '@/components/ui/textarea'
import { CASE_PHASE_OPTIONS, caseCardDigest, caseEntryDecisionLabel, casePhaseLabel, displayPhaseForCaseCard, isCaseCardAnalysisStale } from '@/lib/cases'
import { getDefaultAiConcurrency } from '@/lib/local-db'
import { useCairn } from '@/lib/store'
import type { CaseCard, CaseCardPhase } from '@/lib/types'
import { cn } from '@/lib/utils'

const PHASE_TONES: Record<CaseCardPhase, string> = {
  'pre-entry': 'border-blue-500/25 bg-blue-500/5',
  entry: 'border-emerald-500/25 bg-emerald-500/5',
  intermediate: 'border-amber-500/25 bg-amber-500/5',
  closing: 'border-rose-500/25 bg-rose-500/5',
  reflection: 'border-violet-500/25 bg-violet-500/5',
}

/** BAR 合法区间：bar 序号按 UTC 日重置，最小周期 1 分钟 → 一天最多 1440 根。 */
const MAX_BAR_NUMBER = 1440

/** 折叠行文字：优先用未过期的 AI digest，否则回退原文首行。 */
function summaryLine(card: CaseCard): string {
  const digest = caseCardDigest(card)
  if (digest) return digest.length > 72 ? `${digest.slice(0, 72)}…` : digest
  const first = card.rawText.split('\n').find((line) => line.trim()) ?? ''
  return first.length > 72 ? `${first.slice(0, 72)}…` : first
}

interface CaseCardTimelineProps {
  cards: CaseCard[]
  /** 允许「移动到其他 Case」（Case 详情页开，Trade 页关）。 */
  showMoveToCase?: boolean
  /** 顶部「全部识别」按钮（Trade 页可关）。 */
  showBatchAnalyze?: boolean
  /** 图表/时间线跳转定位目标：展开并滚动到该卡片。 */
  targetCardId?: string
}

/**
 * 心路历程时间线：Case 详情页与 Trade 详情 Case Tab 共用同一份可编辑视图
 * （编辑原文 / AI 重写 / AI 校对、AI 识别、BAR 修正、标签整理、memo 修正、
 * 过期忽略、折叠展开）。排列按展示阶段分组、组内按创建顺序。
 */
export function CaseCardTimeline({ cards, showMoveToCase = true, showBatchAnalyze = true, targetCardId }: CaseCardTimelineProps) {
  const { cases, analyzeCaseCard, previewCaseCardResplit, applyCaseCardResplit, draftCaseCardRewrite, proofreadCaseCard, updateCaseCardText, updateCaseCardBarRef, deleteCaseCard, updateCaseCardAnalysis, moveCaseCard, beginAiTask, completeAiTask } = useCairn()
  const confirm = useConfirm()
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set())
  const [editingCardId, setEditingCardId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [editingBarCardId, setEditingBarCardId] = useState<string | null>(null)
  const [barDraft, setBarDraft] = useState('')
  const [movingCardId, setMovingCardId] = useState<string | null>(null)
  const [moveTargetId, setMoveTargetId] = useState('')
  const [organizingCardIds, setOrganizingCardIds] = useState<Set<string>>(new Set())
  const [analyzingCardIds, setAnalyzingCardIds] = useState<Set<string>>(new Set())
  const [resplittingCardIds, setResplittingCardIds] = useState<Set<string>>(new Set())
  /** 重拆预览会话（0.3.6 两步式）：AI 分段返回后打开对话框，确认才替换原卡 */
  const [resplitDraft, setResplitDraft] = useState<{ card: CaseCard; segments: { text: string; barRef: number | null }[] } | null>(null)
  const [resplitApplying, setResplitApplying] = useState(false)
  /** AI 重写 / AI 校对（0.3.7）：草稿只填进「编辑原文」编辑器由用户落笔；校对
   *  替换对在对话框里逐条勾选，套用才是一次文本修正 */
  const [rewritingCardIds, setRewritingCardIds] = useState<Set<string>>(new Set())
  const [proofreadingCardIds, setProofreadingCardIds] = useState<Set<string>>(new Set())
  const [proofreadDraft, setProofreadDraft] = useState<CaseCardProofreadDraft | null>(null)
  const [analysisErrors, setAnalysisErrors] = useState<Record<string, string>>({})
  const [batchAnalyzing, setBatchAnalyzing] = useState(false)
  const highlightRef = useRef<HTMLDivElement | null>(null)

  const groupedCards = useMemo(() => {
    const groups: Record<CaseCardPhase, CaseCard[]> = {
      'pre-entry': [],
      entry: [],
      intermediate: [],
      closing: [],
      reflection: [],
    }
    for (const card of cards) groups[displayPhaseForCaseCard(card)].push(card)
    return groups
  }, [cards])
  const missingBarCount = useMemo(() => cards.filter((card) => card.barRef == null).length, [cards])
  const staleCount = useMemo(() => cards.filter(isCaseCardAnalysisStale).length, [cards])
  const otherCases = useMemo(
    () => cases.filter((item) => cards.length === 0 || item.id !== cards[0]?.caseId).sort((a, b) => b.createdAt - a.createdAt),
    [cases, cards],
  )

  useEffect(() => {
    if (!targetCardId) return
    setExpandedIds((prev) => new Set(prev).add(targetCardId))
    const article = highlightRef.current?.querySelector(`[data-card-id="${targetCardId}"]`)
    if (article) {
      article.scrollIntoView({ behavior: 'smooth', block: 'center' })
      article.classList.add('ring-2', 'ring-amber-500/60')
      window.setTimeout(() => article.classList.remove('ring-2', 'ring-amber-500/60'), 2000)
    }
  }, [targetCardId])

  function toggleExpanded(cardId: string) {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(cardId)) next.delete(cardId)
      else next.add(cardId)
      return next
    })
  }

  function expandAll() {
    setExpandedIds(new Set(cards.map((card) => card.id)))
  }

  /** 编辑中的草稿未保存时，切到别的编辑目标 / 重写草稿前先确认（否则静默丢弃） */
  async function confirmDiscardDraft(): Promise<boolean> {
    if (editingCardId == null) return true
    const current = cards.find((item) => item.id === editingCardId)
    if (!current || editText === current.rawText) return true
    return confirm({
      title: '放弃未保存的原文修改？',
      description: '当前编辑中的改动还没保存，继续会丢失这份草稿。',
      confirmText: '放弃修改',
      destructive: true,
    })
  }

  async function runAnalysis(cardId: string, instruction?: string, options?: { registerTask?: boolean; skipAdjustedConfirm?: boolean }) {
    const card = cards.find((item) => item.id === cardId)
    if (card?.aiAnalysis?.userAdjusted && !instruction && !options?.skipAdjustedConfirm) {
      const ok = await confirm({
        title: '重新识别这张卡？',
        description: '会覆盖你手动调整过的标签与 memo。',
        confirmText: '重新识别',
      })
      if (!ok) return
    }
    setAnalysisErrors((prev) => {
      if (!prev[cardId]) return prev
      const next = { ...prev }
      delete next[cardId]
      return next
    })
    setAnalyzingCardIds((prev) => new Set(prev).add(cardId))
    try {
      await analyzeCaseCard(cardId, instruction, options)
    } catch (error) {
      setAnalysisErrors((prev) => ({ ...prev, [cardId]: error instanceof Error ? error.message : String(error) }))
    } finally {
      setAnalyzingCardIds((prev) => {
        const next = new Set(prev)
        next.delete(cardId)
        return next
      })
    }
  }

  /** 批量整理限流并发：并发数 = 默认 Provider 的并发设置（设置 → AI，默认 10），
   *  整 Case 几十张卡同时打 provider 容易触发 429（4xx 不在重试白名单）。
   *  任务中心只记一个批量任务（内部单卡不重复注册），任一张失败整体标失败。 */
  async function analyzeAllCards() {
    if (!cards.length) return
    const taskId = beginAiTask({
      kind: 'analysis',
      label: `全部识别 · ${cards.length} 张`,
      targetType: 'case',
      targetId: cards[0]?.caseId,
    })
    const concurrency = await getDefaultAiConcurrency().catch(() => 10)
    const failures: string[] = []
    setBatchAnalyzing(true)
    // 手动修正过的卡先逐个确认：并发 worker 各自 await confirm 会互相顶替
    // （确认框单槽），被顶掉的卡被当取消静默跳过且不计入失败
    const queue: string[] = []
    let declinedAdjusted = 0
    for (const card of cards) {
      if (card.aiAnalysis?.userAdjusted) {
        const ok = await confirm({
          title: '重新识别这张卡？',
          description: '会覆盖你手动调整过的标签与 memo。批量识别会逐张询问手动修正过的卡。',
          confirmText: '重新识别',
        })
        if (!ok) {
          declinedAdjusted += 1
          continue
        }
      }
      queue.push(card.id)
    }
    const workers = Array.from({ length: Math.max(1, Math.min(concurrency, queue.length)) }, async () => {
      for (;;) {
        const cardId = queue.shift()
        if (cardId == null) return
        try {
          await runAnalysis(cardId, undefined, { registerTask: false, skipAdjustedConfirm: true })
        } catch (error) {
          failures.push(error instanceof Error ? error.message : String(error))
        }
      }
    })
    await Promise.all(workers)
    setBatchAnalyzing(false)
    if (declinedAdjusted > 0) {
      toast.info(`已跳过 ${declinedAdjusted} 张手动修正过的卡`)
    }
    completeAiTask(taskId, failures.length === 0
      ? { ok: true }
      : { ok: false, error: `${failures.length}/${cards.length} 张失败：${failures[0]}` })
  }

  /** AI 重拆一张已有卡（三个点菜单，0.3.6 起两步式）：先跑 AI 出预览对话框
   *  （可改文字/BAR、并入上一张），确认才替换原卡；失败原因就地显示（任务中心也有）。 */
  async function runResplit(card: CaseCard) {
    if (resplittingCardIds.has(card.id)) return
    setResplittingCardIds((prev) => new Set(prev).add(card.id))
    try {
      const segments = await previewCaseCardResplit(card.id)
      setResplitDraft({ card, segments: segments.map((segment) => ({ text: segment.text, barRef: segment.barRef })) })
    } catch (error) {
      setAnalysisErrors((prev) => ({ ...prev, [card.id]: error instanceof Error ? error.message : String(error) }))
    } finally {
      setResplittingCardIds((prev) => {
        const next = new Set(prev)
        next.delete(card.id)
        return next
      })
    }
  }

  function updateResplitSegment(index: number, patch: { text?: string; barRef?: number | null }) {
    setResplitDraft((prev) => {
      if (!prev) return prev
      const segments = prev.segments.map((segment, i) => (i === index ? { ...segment, ...patch } : segment))
      return { ...prev, segments }
    })
  }

  function mergeResplitSegment(index: number) {
    setResplitDraft((prev) => {
      if (!prev || index <= 0) return prev
      const segments = [...prev.segments]
      segments[index - 1] = { ...segments[index - 1], text: segments[index - 1].text + segments[index].text }
      segments.splice(index, 1)
      return { ...prev, segments }
    })
  }

  async function confirmResplit() {
    if (!resplitDraft || resplitApplying) return
    const segments = resplitDraft.segments.map((segment) => ({ text: segment.text.trim(), barRef: segment.barRef }))
    if (segments.some((segment) => !segment.text)) {
      toast.error('有一张卡是空的')
      return
    }
    setResplitApplying(true)
    try {
      const count = await applyCaseCardResplit(resplitDraft.card.id, resplitDraft.card.rawText, segments)
      setResplitDraft(null)
      toast.success(`已拆成 ${count} 张卡`)
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error))
    } finally {
      setResplitApplying(false)
    }
  }

  /** AI 重写（0.3.7）：草稿不落库，直接填进「编辑原文」编辑器——用户过目/修改后
   *  保存才落笔（历史存档照旧）。失败原因就地显示（任务中心也有）。 */
  async function runRewrite(card: CaseCard) {
    if (rewritingCardIds.has(card.id)) return
    // 重写草稿会整体替换编辑器内容——当前有未保存修改时先确认
    if (!(await confirmDiscardDraft())) return
    setRewritingCardIds((prev) => new Set(prev).add(card.id))
    try {
      const text = await draftCaseCardRewrite(card.id)
      setEditingCardId(card.id)
      setEditText(text)
      toast.success('草稿已生成，请过目后保存')
    } catch (error) {
      setAnalysisErrors((prev) => ({ ...prev, [card.id]: error instanceof Error ? error.message : String(error) }))
    } finally {
      setRewritingCardIds((prev) => {
        const next = new Set(prev)
        next.delete(card.id)
        return next
      })
    }
  }

  /** AI 校对（0.3.7）：替换对候选进对话框逐条勾选；没有发现明显错误就不打扰。 */
  async function runProofread(card: CaseCard) {
    if (proofreadingCardIds.has(card.id)) return
    setProofreadingCardIds((prev) => new Set(prev).add(card.id))
    try {
      const corrections = await proofreadCaseCard(card.id)
      if (corrections.length === 0) {
        toast.info('AI 未发现明显错误')
        return
      }
      setProofreadDraft({ card, corrections })
    } catch (error) {
      setAnalysisErrors((prev) => ({ ...prev, [card.id]: error instanceof Error ? error.message : String(error) }))
    } finally {
      setProofreadingCardIds((prev) => {
        const next = new Set(prev)
        next.delete(card.id)
        return next
      })
    }
  }

  /** 套用勾选的校对修正 = 一次正常文本修正（历史入档、AI 识别标过期） */
  function applyProofread(cardId: string, nextText: string, count: number) {
    updateCaseCardText(cardId, nextText)
    setProofreadDraft(null)
    toast.success(`已套用 ${count} 处修正（原表述已存档）`)
  }

  function saveBarEdit(cardId: string) {
    const trimmed = barDraft.trim()
    if (trimmed === '') {
      updateCaseCardBarRef(cardId, null)
    } else {
      const parsed = Number(trimmed)
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_BAR_NUMBER) return
      updateCaseCardBarRef(cardId, parsed)
    }
    setEditingBarCardId(null)
    setBarDraft('')
  }

  const allExpanded = cards.length > 0 && cards.every((card) => expandedIds.has(card.id))

  return (
    <Card ref={highlightRef}>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
        <div className="flex flex-col gap-1.5">
          <CardTitle className="text-base">心路历程</CardTitle>
          {(missingBarCount > 0 || staleCount > 0) && (
            <CardDescription>
              {missingBarCount > 0 && <span className="text-amber-600 dark:text-amber-400">{missingBarCount} 张缺 BAR</span>}
              {missingBarCount > 0 && staleCount > 0 && ' · '}
              {staleCount > 0 && <span className="text-amber-600 dark:text-amber-400">{staleCount} 张需重新识别</span>}
            </CardDescription>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" className="h-8" onClick={allExpanded ? () => setExpandedIds(new Set()) : expandAll}>
            {allExpanded ? <ChevronDown data-icon="inline-start" /> : <ChevronRight data-icon="inline-start" />}
            {allExpanded ? '全部收起' : '全部展开'}
          </Button>
          {showBatchAnalyze && (
            <Button
              variant="outline"
              size="sm"
              className="h-8"
              disabled={batchAnalyzing || analyzingCardIds.size > 0 || cards.length === 0}
              onClick={analyzeAllCards}
            >
              <Sparkles className={cn('size-3.5', batchAnalyzing && 'animate-pulse')} data-icon="inline-start" />
              {batchAnalyzing ? '识别中…' : '全部识别'}
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-6">
        {cards.length === 0 ? (
          <div className="rounded-lg border border-dashed py-10 text-center text-sm text-muted-foreground">还没有 Card。</div>
        ) : CASE_PHASE_OPTIONS.map((option) => {
          const phaseCards = groupedCards[option.value]
          if (phaseCards.length === 0) return null
          return (
            <section key={option.value} className="flex flex-col gap-3">
              <div className="flex items-center gap-2"><h2 className="font-medium">{option.label}</h2><Badge variant="outline">{phaseCards.length}</Badge></div>
              {phaseCards.map((card) => {
                const expanded = expandedIds.has(card.id)
                return (
                  <article
                    key={card.id}
                    data-card-id={card.id}
                    className={cn('rounded-lg border', expanded ? 'p-4' : 'px-3 py-2', PHASE_TONES[option.value])}
                  >
                    {expanded ? (
                      <>
                        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant="outline">{casePhaseLabel[card.phase]}</Badge>
                            {card.entryDecision && <Badge variant="secondary">{caseEntryDecisionLabel[card.entryDecision]}</Badge>}
                            {card.phase !== option.value && <span className="text-xs text-muted-foreground">展示于 {option.label}</span>}
                            <Button
                              variant="ghost"
                              size="sm"
                              className={cn('h-6 gap-1 px-1.5 text-xs', card.barRef == null ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground')}
                              title={card.barRef == null ? '这张卡没有 BAR 引用，点击补填' : '点击修正 BAR（语音误识别或填错时）'}
                              onClick={() => {
                                setEditingBarCardId((prev) => (prev === card.id ? null : card.id))
                                setBarDraft(card.barRef != null ? String(card.barRef) : '')
                              }}
                            >
                              {card.barRef != null ? `BAR ${card.barRef}` : '缺 BAR'}
                            </Button>
                          </div>
                          <div className="flex items-center gap-1">
                            <span
                              className="text-xs text-muted-foreground"
                              title={card.rawTextHistory && card.rawTextHistory.length > 0
                                ? `已修正 ${card.rawTextHistory.length} 次：\n${card.rawTextHistory.join('\n──\n')}`
                                : undefined}
                            >
                              <RelativeTime ms={card.createdAt} />
                            </span>
                            <Button
                              variant="ghost"
                              size="sm"
                              className="h-7 gap-1 px-2 text-muted-foreground"
                              disabled={analyzingCardIds.has(card.id)}
                              onClick={() => runAnalysis(card.id)}
                            >
                              <Sparkles className={cn('size-3.5', analyzingCardIds.has(card.id) && 'animate-pulse')} />
                              {analyzingCardIds.has(card.id) ? '识别中…' : card.aiAnalysis ? '重新识别' : 'AI 识别'}
                            </Button>
                            <DropdownMenu>
                              <DropdownMenuTrigger
                                render={
                                  <Button variant="ghost" size="sm" className="h-7 w-7 p-0 text-muted-foreground" aria-label="更多操作">
                                    <MoreHorizontal className="size-3.5" />
                                  </Button>
                                }
                              />
                              <DropdownMenuContent align="end">
                                <DropdownMenuItem
                                  onClick={() => {
                                    if (editingCardId === card.id) {
                                      setEditingCardId(null)
                                      return
                                    }
                                    void (async () => {
                                      if (!(await confirmDiscardDraft())) return
                                      setEditingCardId(card.id)
                                      setEditText(card.rawText)
                                    })()
                                  }}
                                >
                                  <Pencil />
                                  {editingCardId === card.id ? '收起编辑' : '编辑原文'}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled={rewritingCardIds.has(card.id)}
                                  onClick={() => void runRewrite(card)}
                                >
                                  <WandSparkles />
                                  {rewritingCardIds.has(card.id) ? '重写中…' : 'AI 重写'}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  disabled={proofreadingCardIds.has(card.id)}
                                  onClick={() => void runProofread(card)}
                                >
                                  <SpellCheck />
                                  {proofreadingCardIds.has(card.id) ? '校对中…' : 'AI 校对'}
                                </DropdownMenuItem>
                                {showMoveToCase && otherCases.length > 0 && (
                                  <DropdownMenuItem
                                    onClick={() => {
                                      setMovingCardId((prev) => (prev === card.id ? null : card.id))
                                      setMoveTargetId('')
                                    }}
                                  >
                                    <ArrowRightLeft />
                                    移动到其他 Case
                                  </DropdownMenuItem>
                                )}
                                <DropdownMenuItem onClick={() => void runResplit(card)}>
                                  <Split />
                                  {resplittingCardIds.has(card.id) ? '重拆中…' : 'AI 重拆此卡'}
                                </DropdownMenuItem>
                                <DropdownMenuItem
                                  variant="destructive"
                                  onClick={() => {
                                    void confirm({
                                      title: '删除这张卡片？',
                                      description: '原文与 AI 分析一起移除（软删除，可从备份恢复）。',
                                      confirmText: '删除',
                                      destructive: true,
                                    }).then((ok) => {
                                      if (ok) {
                                        deleteCaseCard(card.id)
                                        toast.success('已删除卡片')
                                      }
                                    })
                                  }}
                                >
                                  <Trash2 />
                                  删除这张卡
                                </DropdownMenuItem>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </div>
                        </div>
                        {editingBarCardId === card.id && (
                          <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg bg-background/70 p-2">
                            <Input
                              className="h-8 w-28"
                              type="number"
                              min="1"
                              step="1"
                              max={MAX_BAR_NUMBER}
                              value={barDraft}
                              placeholder="BAR 序号"
                              onChange={(event) => setBarDraft(event.target.value)}
                              onKeyDown={(event) => {
                                if (event.key === 'Enter') saveBarEdit(card.id)
                                if (event.key === 'Escape') setEditingBarCardId(null)
                              }}
                            />
                            <Button size="sm" className="h-8" onClick={() => saveBarEdit(card.id)}>保存</Button>
                            {card.barRef != null && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 text-muted-foreground"
                                title="清除 BAR 引用（这张卡按创建顺序放置）"
                                onClick={() => {
                                  updateCaseCardBarRef(card.id, null)
                                  setEditingBarCardId(null)
                                }}
                              >
                                清除
                              </Button>
                            )}
                            <Button variant="ghost" size="sm" className="h-8" onClick={() => setEditingBarCardId(null)}>取消</Button>
                          </div>
                        )}
                        {editingCardId === card.id ? (
                          <div className="flex flex-col gap-2">
                            <Textarea rows={8} value={editText} onChange={(event) => setEditText(event.target.value)} />
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-xs text-muted-foreground">
                                保存后原表述自动进历史存档；AI 识别标记过期，可一键重跑
                              </span>
                              {editText !== card.rawText && (
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  className="h-7 shrink-0 text-muted-foreground"
                                  title="放弃修改（含 AI 草稿），回到当前保存的原文"
                                  onClick={() => setEditText(card.rawText)}
                                >
                                  恢复原文
                                </Button>
                              )}
                            </div>
                            <div className="flex justify-end gap-2">
                              <Button variant="ghost" size="sm" onClick={() => setEditingCardId(null)}>取消</Button>
                              <Button size="sm" disabled={!editText.trim() || editText.trim() === card.rawText.trim()} onClick={() => {
                                const trimmed = editText.trim()
                                if (trimmed) updateCaseCardText(card.id, trimmed)
                                setEditingCardId(null)
                                setEditText('')
                              }}>保存</Button>
                            </div>
                          </div>
                        ) : card.aiAnalysis && card.aiAnalysis.labels.length > 0 ? (
                          organizingCardIds.has(card.id) ? (
                            <EditableHighlightedCaseCardText
                              text={card.rawText}
                              labels={card.aiAnalysis.labels}
                              onLabelsChange={(labels) => updateCaseCardAnalysis(card.id, (prev) => ({ ...prev, labels }))}
                            />
                          ) : (
                            <div className="group">
                              <HighlightedCaseCardText text={card.rawText} labels={card.aiAnalysis.labels} />
                              <button
                                type="button"
                                className="mt-1 text-xs text-muted-foreground underline decoration-dotted underline-offset-2 hover:text-foreground"
                                onClick={() => setOrganizingCardIds((prev) => new Set(prev).add(card.id))}
                              >
                                编辑标签
                              </button>
                            </div>
                          )
                        ) : (
                          <p className="whitespace-pre-wrap text-sm leading-6">{card.rawText}</p>
                        )}
                        {analysisErrors[card.id] && (
                          <p className="mt-2 rounded-md border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">{analysisErrors[card.id]}</p>
                        )}
                        <CaseCardAnalysisView
                          card={card}
                          busy={analyzingCardIds.has(card.id)}
                          onRetry={(instruction) => runAnalysis(card.id, instruction)}
                          onEditAnalysis={(updater) => updateCaseCardAnalysis(card.id, updater)}
                        />
                        {movingCardId === card.id && (
                          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-background/70 p-2">
                            <Select
                              items={otherCases.map((item) => ({ value: item.id, label: item.title }))}
                              value={moveTargetId || undefined}
                              onValueChange={(value) => setMoveTargetId(value ?? '')}
                            >
                              <SelectTrigger className="h-8 w-56"><SelectValue placeholder="选择目标 Case" /></SelectTrigger>
                              <SelectContent>
                                <SelectGroup>
                                  {otherCases.map((item) => <SelectItem key={item.id} value={item.id}>{item.title}</SelectItem>)}
                                </SelectGroup>
                              </SelectContent>
                            </Select>
                            <Button size="sm" className="h-8" disabled={!moveTargetId} onClick={() => {
                              if (!moveTargetId) return
                              moveCaseCard(card.id, moveTargetId)
                              setMovingCardId(null)
                              setMoveTargetId('')
                            }}>移动</Button>
                            <Button variant="ghost" size="sm" className="h-8" onClick={() => setMovingCardId(null)}>取消</Button>
                          </div>
                        )}
                        <button
                          type="button"
                          className="mt-2 flex w-full items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                          onClick={() => toggleExpanded(card.id)}
                        >
                          <ChevronDown className="size-3.5" />收起
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="flex w-full items-center gap-2 text-left"
                        onClick={() => toggleExpanded(card.id)}
                        aria-expanded={expanded}
                      >
                        <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
                        <Badge variant="outline" className="shrink-0">{casePhaseLabel[card.phase]}</Badge>
                        {card.entryDecision && <Badge variant="secondary" className="shrink-0">{caseEntryDecisionLabel[card.entryDecision]}</Badge>}
                        <span
                          className={cn('shrink-0 rounded-sm px-1.5 py-0.5 text-xs', card.barRef == null
                            ? 'bg-amber-500/10 text-amber-600 dark:text-amber-400'
                            : 'bg-muted text-muted-foreground')}
                        >
                          {card.barRef != null ? `BAR ${card.barRef}` : '缺 BAR'}
                        </span>
                        {isCaseCardAnalysisStale(card) && <span className="shrink-0 rounded-sm bg-amber-500/10 px-1.5 py-0.5 text-xs text-amber-600 dark:text-amber-400">需重新识别</span>}
                        <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">{summaryLine(card)}</span>
                        <RelativeTime ms={card.createdAt} className="shrink-0 text-xs text-muted-foreground" />
                      </button>
                    )}
                  </article>
                )
              })}
            </section>
          )
        })}
      </CardContent>
      <Dialog open={resplitDraft != null} onOpenChange={(open) => { if (!open && !resplitApplying) setResplitDraft(null) }}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>重拆预览 · {resplitDraft?.segments.length ?? 0} 张卡</DialogTitle>
            <DialogDescription>
              确认后原卡会被替换（可从备份恢复），AI 识别会重新跑。可改文字与 BAR，或把一段并入上一张；只剩 1 张时不可替换。
            </DialogDescription>
          </DialogHeader>
          <div className="flex max-h-[52vh] flex-col gap-3 overflow-y-auto">
            {resplitDraft?.segments.map((segment, index) => (
              <div key={index} className="flex flex-col gap-2 rounded-lg border p-3">
                <Textarea
                  rows={3}
                  value={segment.text}
                  onChange={(event) => updateResplitSegment(index, { text: event.target.value })}
                />
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">#{index + 1}</span>
                  <Input
                    className="h-8 w-24"
                    type="number"
                    min="1"
                    step="1"
                    max={MAX_BAR_NUMBER}
                    placeholder="BAR"
                    value={segment.barRef ?? ''}
                    onChange={(event) => {
                      const raw = event.target.value
                      // 与其余 BAR 入口同口径：空清除、整数 1–1440 之外视为无效清空，
                      // 不把非法值透传给后端（整次重拆会报错失败）
                      if (raw === '') {
                        updateResplitSegment(index, { barRef: null })
                        return
                      }
                      const parsed = Number(raw)
                      updateResplitSegment(index, {
                        barRef: Number.isInteger(parsed) && parsed >= 1 && parsed <= MAX_BAR_NUMBER ? parsed : null,
                      })
                    }}
                  />
                  <Button variant="ghost" size="sm" className="h-8 text-muted-foreground" disabled={index === 0} onClick={() => mergeResplitSegment(index)}>
                    并入上一张
                  </Button>
                  <span className="ml-auto text-xs text-muted-foreground">{segment.text.trim().replace(/\s/g, '').length} 字</span>
                </div>
              </div>
            ))}
          </div>
          <DialogFooter>
            <Button variant="ghost" disabled={resplitApplying} onClick={() => setResplitDraft(null)}>取消</Button>
            <Button
              variant="destructive"
              disabled={(resplitDraft?.segments.length ?? 0) < 2 || resplitApplying || (resplitDraft?.segments.some((segment) => !segment.text.trim()) ?? false)}
              onClick={() => void confirmResplit()}
            >
              {resplitApplying ? '替换中…' : `替换为 ${resplitDraft?.segments.length ?? 0} 张`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <CaseCardCorrectionDialog
        draft={proofreadDraft}
        onClose={() => setProofreadDraft(null)}
        onApply={applyProofread}
      />
    </Card>
  )
}
