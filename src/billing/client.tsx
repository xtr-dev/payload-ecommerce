'use client'

import { Button, useDocumentInfo, useFormFields } from '@payloadcms/ui'
import { useState } from 'react'

interface RefundResponse {
  error?: string
  order?: { paymentStatus?: string; status?: string }
  refund?: { failureReason?: null | string; status: string }
}

/**
 * The "Refund order" control in an order's admin sidebar, added by `ecommerceBilling()`. Calls
 * `POST /api/<orders>/:id/refund`, which refunds the order's payment in full. Shown on a paid order
 * that is not cancelled or refunded, to users who may save the order. The endpoint decides with
 * the `access` option, so a user it refuses sees its error.
 */
export const RefundOrderButton = () => {
  const { collectionSlug, hasSavePermission, id } = useDocumentInfo()
  const paymentStatus = useFormFields(([fields]) => fields.paymentStatus?.value as string | undefined)
  const status = useFormFields(([fields]) => fields.status?.value as string | undefined)
  const [state, setState] = useState<{ busy?: boolean; error?: boolean; message?: string }>({})

  if (!id || !hasSavePermission || paymentStatus !== 'paid' || status === 'refunded' || status === 'cancelled') {
    return null
  }

  const refund = async () => {
    if (!window.confirm('Refund this order in full? Its items go back into stock.')) {
      return
    }
    setState({ busy: true })
    const response = await fetch(`/api/${collectionSlug}/${id}/refund`, { credentials: 'include', method: 'POST' })
    const body = (await response.json().catch(() => ({}))) as RefundResponse
    if (!response.ok || !body.refund) {
      setState({ error: true, message: body.error ?? 'Refund failed.' })
      return
    }
    if (body.refund.status === 'failed') {
      setState({ error: true, message: body.refund.failureReason ?? 'The payment provider refused the refund.' })
      return
    }
    setState({ message: `Refund ${body.refund.status}. The order is now ${body.order?.status ?? 'updated'}.` })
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
