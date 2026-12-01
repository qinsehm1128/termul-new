import { Check, HelpCircle, Send, X } from 'lucide-react'
import React, { useCallback, useMemo, useState } from 'react'
import type { AskAnswerPayload, AskQuestionItem, AskRequestItem } from '@qb/core/types'
import { cn } from '@qb/core/utils'

interface QuestionDraft {
  selected: string[]
  other: string
}

export function AskCard({
  ask,
  onSubmit,
  onCancel
}: {
  ask: AskRequestItem
  onSubmit: (requestId: string, answers: AskAnswerPayload[]) => void
  onCancel: (requestId: string) => void
}) {
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>(() => {
    const init: Record<string, QuestionDraft> = {}
    for (const q of ask.questions) {
      init[q.key] = { selected: [], other: '' }
    }
    return init
  })
  const [submitting, setSubmitting] = useState(false)

  const toggleOption = useCallback((q: AskQuestionItem, option: string) => {
    setDrafts((prev) => {
      const cur = prev[q.key] || { selected: [], other: '' }
      if (q.multi) {
        const exists = cur.selected.includes(option)
        const nextSel = exists ? cur.selected.filter((item) => item !== option) : [...cur.selected, option]
        return { ...prev, [q.key]: { ...cur, selected: nextSel } }
      }
      const nextSel = cur.selected[0] === option ? [] : [option]
      return { ...prev, [q.key]: { selected: nextSel, other: nextSel.length ? '' : cur.other } }
    })
  }, [])

  const updateOther = useCallback((q: AskQuestionItem, value: string) => {
    setDrafts((prev) => {
      const cur = prev[q.key] || { selected: [], other: '' }
      const nextSel = !q.multi && value.trim() ? [] : cur.selected
      return { ...prev, [q.key]: { selected: nextSel, other: value } }
    })
  }, [])

  const builtAnswers = useMemo<AskAnswerPayload[]>(() => {
    return ask.questions.map((q) => {
      const d = drafts[q.key] || { selected: [], other: '' }
      const list = [...d.selected]
      const custom = d.other.trim()
      if (custom) list.push(custom)
      return { key: q.key, answers: list }
    })
  }, [ask.questions, drafts])

  const canSubmit = useMemo(
    () => !submitting && builtAnswers.every((a) => a.answers.length > 0),
    [submitting, builtAnswers]
  )

  const handleSubmit = useCallback(() => {
    if (!canSubmit) return
    setSubmitting(true)
    onSubmit(ask.request_id, builtAnswers)
  }, [canSubmit, onSubmit, ask.request_id, builtAnswers])

  const handleCancel = useCallback(() => {
    if (submitting) return
    setSubmitting(true)
    onCancel(ask.request_id)
  }, [submitting, onCancel, ask.request_id])

  return (
    <div className="mx-auto max-w-3xl rounded-2xl border border-primary/35 bg-card/95 p-3.5 shadow-lg">
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[12.5px] font-semibold text-foreground">
          <HelpCircle className="size-4 shrink-0 text-primary" />
          <span>需要你确认</span>
          {ask.questions.length > 1 ? (
            <span className="rounded-full bg-secondary px-2 py-0.5 text-[10.5px] font-normal text-muted-foreground">
              {ask.questions.length} 项
            </span>
          ) : null}
        </div>
        <button
          type="button"
          disabled={submitting}
          onClick={handleCancel}
          className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-[11.5px] text-muted-foreground hover:bg-secondary hover:text-foreground disabled:opacity-40"
        >
          <X className="size-3.5" />
          <span>跳过</span>
        </button>
      </div>

      <div className="space-y-3.5">
        {ask.questions.map((q, qIdx) => {
          const d = drafts[q.key] || { selected: [], other: '' }
          return (
            <div key={q.key} className="space-y-2">
              <div className="text-[13px] font-medium leading-snug text-foreground">
                {ask.questions.length > 1 ? `${qIdx + 1}. ` : ''}
                {q.question}
                {q.multi ? (
                  <span className="ml-1.5 text-[11px] font-normal text-muted-foreground">多选</span>
                ) : null}
              </div>

              {q.options.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                  {q.options.map((opt) => {
                    const active = d.selected.includes(opt)
                    return (
                      <button
                        key={opt}
                        type="button"
                        disabled={submitting}
                        onClick={() => toggleOption(q, opt)}
                        className={cn(
                          'inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border px-3 py-1.5 text-left text-[12.5px] transition-colors sm:min-h-[32px]',
                          active
                            ? 'border-primary bg-primary/15 font-medium text-primary'
                            : 'border-border/80 bg-secondary/40 text-foreground hover:border-border hover:bg-secondary/75'
                        )}
                      >
                        {active ? <Check className="size-3.5 shrink-0" /> : null}
                        <span>{opt}</span>
                      </button>
                    )
                  })}
                </div>
              ) : null}

              <input
                type="text"
                disabled={submitting}
                value={d.other}
                onChange={(e) => updateOther(q, e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canSubmit && ask.questions.length === 1) {
                    e.preventDefault()
                    handleSubmit()
                  }
                }}
                placeholder={q.options.length > 0 ? '其他（可选自定义输入）' : '输入你的回答…'}
                aria-label={q.question}
                className="w-full rounded-xl border border-border/80 bg-background/80 px-3 py-2 text-[12.5px] text-foreground outline-none placeholder:text-muted-foreground focus:border-primary/60 focus:ring-2 focus:ring-primary/15"
              />
            </div>
          )
        })}
      </div>

      <div className="mt-3.5 flex items-center justify-end gap-2 border-t border-border/50 pt-2.5">
        <button
          type="button"
          disabled={!canSubmit}
          onClick={handleSubmit}
          className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-[12.5px] font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-40 sm:h-8"
        >
          <Send className="size-3.5" />
          <span>提交回答</span>
        </button>
      </div>
    </div>
  )
}
