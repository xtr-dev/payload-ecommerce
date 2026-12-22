'use client'

import { Button, useDocumentInfo, useFormFields } from '@payloadcms/ui'
import { useEffect, useState } from 'react'

interface RefundResponse {
  error?: string
  order?: { paymentStatus?: string; status?: string }
  refunds?: Array<{ failureReason?: null | string; status: string }>
}

/**
 * The "Refund order" control in an order's admin sidebar, added by `ecommerceBilling()`. Calls
 * `POST /api/<orders>/:id/refund` without an amount, which refunds everything the order paid. Shown on an
 * order whose `paymentStatus` is `paid` or `partially_paid`, also a cancelled one (cancelling does not refund), to users the endpoint allows (it answers
 * `GET` on the same path with `{ allowed }`, decided by the `access` option).
 */
export const RefundOrderButton = () => {
  const { collectionSlug, id } = useDocumentInfo()
  const paymentStatus = useFormFields(([fields]) => fields.paymentStatus?.value as string | undefined)
  const status = useFormFields(([fields]) => fields.status?.value as string | undefined)
  const [state, setState] = useState<{ busy?: boolean; error?: boolean; message?: string }>({})
  const [allowed, setAllowed] = useState(false)

  useEffect(() => {
    if (!id) {
      return
    }
    let current = true
    void fetch(`/api/${collectionSlug}/${id}/refund`, { credentials: 'include' })
      .then((response) => (response.ok ? (response.json() as Promise<{ allowed?: boolean }>) : ({} as { allowed?: boolean })))
      .then((body) => current && setAllowed(body.allowed === true))
      .catch(() => current && setAllowed(false))
    return () => {
      current = false
    }
  }, [collectionSlug, id])

  if (!id || !allowed || (paymentStatus !== 'paid' && paymentStatus !== 'partially_paid') || status === 'refunded') {
    return null
  }

  const refund = async () => {
    if (!window.confirm('Refund this order in full? Its items go back into stock.')) {
      return
    }
    setState({ busy: true })
    const response = await fetch(`/api/${collectionSlug}/${id}/refund`, { credentials: 'include', method: 'POST' })
    const body = (await response.json().catch(() => ({}))) as RefundResponse
    if (!response.ok || !body.refunds?.length) {
      setState({ error: true, message: body.error ?? 'Refund failed.' })
      return
    }
    const failed = body.refunds.find((refund) => refund.status === 'failed')
    if (failed) {
      setState({ error: true, message: `${failed.failureReason ?? 'The payment provider refused the refund.'} Press the button again to try a new refund.` })
      return
    }
    const statuses = [...new Set(body.refunds.map((refund) => refund.status))].join(', ')
    setState({ message: `Refund ${statuses}. The order is now ${body.order?.status ?? 'updated'}.` })
    // The form still holds the old status; a reload shows the stored one.
    window.setTimeout(() => window.location.reload(), 800)
  }

  return (
    <div className="field-type" style={{ marginBottom: 'var(--base)' }}>
      <Button buttonStyle="secondary" disabled={state.busy} onClick={refund} size="small">
        {state.busy ? 'Refunding…' : 'Refund order'}
      </Button>
      <p style={{ color: 'var(--theme-elevation-500)', marginTop: 'calc(var(--base) / 2)' }}>
        Refunds the payment through its provider and puts the items back into stock.
      </p>
      {state.message && (
        <p role="status" style={{ color: state.error ? 'var(--theme-error-500)' : 'var(--theme-success-500)' }}>
          {state.message}
        </p>
      )}
    </div>
  )
}
