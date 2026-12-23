import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

type CapturedProcessor = (job: unknown) => Promise<unknown>
let capturedProcessor: CapturedProcessor | null = null
const mockWorkerInstance = { on: vi.fn() }

vi.mock('bullmq', () => ({
  Worker: class MockWorker {
    on = vi.fn()
    constructor(_name: unknown, processor: CapturedProcessor) {
      capturedProcessor = processor
      Object.assign(this, mockWorkerInstance)
    }
  },
}))
vi.mock('@/config/redis', () => ({ createRedisConnection: vi.fn(() => ({})) }))
vi.mock('@/repositories/order.repository', () => ({
  OrderRepository: {
    findById: vi.fn(), updateStatus: vi.fn(), setProviderOrderId: vi.fn(), setProviderResponse: vi.fn(),
  },
}))
vi.mock('@/repositories/product.repository', () => ({ ProductRepository: { findById: vi.fn() } }))
vi.mock('@/providers/provider.factory', () => ({ getProvider: vi.fn() }))

import { startFulfillmentWorker, handleJobFailure } from '@/queue/fulfillment.worker'
import { OrderRepository } from '@/repositories/order.repository'
import { ProductRepository } from '@/repositories/product.repository'
import { getProvider } from '@/providers/provider.factory'

function makeMockJob(data: Record<string, unknown>) {
  return { id: 'job-1', data, updateProgress: vi.fn().mockResolvedValue(undefined) }
}

type FailedListener = (job: unknown, err: Error) => void

/** Returns the listener the worker registered for BullMQ's `failed` event. */
function getFailedListener(): FailedListener {
  const call = mockWorkerInstance.on.mock.calls.find(([event]) => event === 'failed')
  if (!call) throw new Error('The worker did not register a failed listener')
  return call[1] as FailedListener
}

/** A job that has failed; by default it has used all 3 of its attempts. */
function makeFailedJob(data: Record<string, unknown>, attemptsMade = 3) {
  return { id: 'job-1', data, attemptsMade, opts: { attempts: 3 } }
}

/** Lets promises that a listener started without awaiting settle. */
function flushPromises(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve))
}

const mockOrder = {
  id: 'order-1', userId: 'user-1', productId: 'prod-1', providerId: 'prov-1', status: 'PENDING',
  amount: 5000, currency: 'NGN', customerEmail: 'user@example.com', providerOrderId: null,
}
const mockProduct = {
  id: 'prod-1', name: 'Netflix', providerId: 'prov-1', providerProductId: 'ext-123', price: 5000, currency: 'NGN',
}

describe('Fulfillment Worker', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    capturedProcessor = null
    startFulfillmentWorker()
  })

  it('resolves the provider by ID and records a completed fulfillment', async () => {
    vi.mocked(OrderRepository.findById).mockResolvedValueOnce(mockOrder as never)
    vi.mocked(ProductRepository.findById).mockResolvedValueOnce(mockProduct as never)
    vi.mocked(getProvider).mockResolvedValueOnce({
      fulfillOrder: vi.fn().mockResolvedValueOnce({ status: 'COMPLETED', providerOrderId: 'prov-order-123' }),
    } as never)

    const job = makeMockJob({ orderId: 'order-1', productId: 'prod-1' })
    const result = await capturedProcessor!(job)

    expect(result).toEqual({ status: 'COMPLETED', providerOrderId: 'prov-order-123' })
    expect(getProvider).toHaveBeenCalledWith('prov-1')
    expect(OrderRepository.setProviderOrderId).toHaveBeenCalledWith('order-1', 'prov-order-123')
    expect(OrderRepository.setProviderResponse).toHaveBeenCalledWith('order-1', expect.objectContaining({ status: 'COMPLETED' }))
    expect(OrderRepository.updateStatus).toHaveBeenCalledWith('order-1', 'COMPLETED')
  })

  it('records a provider failure as a failed order', async () => {
    vi.mocked(OrderRepository.findById).mockResolvedValueOnce(mockOrder as never)
    vi.mocked(ProductRepository.findById).mockResolvedValueOnce(mockProduct as never)
    vi.mocked(getProvider).mockResolvedValueOnce({
      fulfillOrder: vi.fn().mockResolvedValueOnce({ status: 'FAILED', providerOrderId: null }),
    } as never)

    const result = await capturedProcessor!(makeMockJob({ orderId: 'order-1', productId: 'prod-1' }))

    expect(result).toMatchObject({ status: 'FAILED' })
    expect(OrderRepository.updateStatus).toHaveBeenCalledWith('order-1', 'FAILED')
  })

  it('throws when the order or product does not exist', async () => {
    vi.mocked(OrderRepository.findById).mockResolvedValueOnce(null)
    vi.mocked(ProductRepository.findById).mockResolvedValueOnce(null)

    await expect(capturedProcessor!(makeMockJob({ orderId: 'bad-id', productId: 'bad-id' }))).rejects.toThrow('Order or product not found')
  })

  describe('failed job listener', () => {
    let errorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    })

    afterEach(() => {
      errorSpy.mockRestore()
    })

    it('does not mark an order as failed when the failed job has no order (status poll)', async () => {
      const pollJob = makeFailedJob({ orderId: '', productId: '', userId: '' })

      getFailedListener()(pollJob, new Error('reads are blocked'))
      await flushPromises()

      expect(OrderRepository.updateStatus).not.toHaveBeenCalled()
    })

    it('marks the order as failed once the job has used all its attempts', async () => {
      const job = makeFailedJob({ orderId: 'order-1', productId: 'prod-1', userId: 'user-1' })

      await handleJobFailure(job as never, new Error('provider down'))

      expect(OrderRepository.updateStatus).toHaveBeenCalledWith('order-1', 'FAILED')
    })

    it('leaves the order alone while the job still has attempts left', async () => {
      const job = makeFailedJob({ orderId: 'order-1', productId: 'prod-1', userId: 'user-1' }, 1)

      await handleJobFailure(job as never, new Error('provider down'))

      expect(OrderRepository.updateStatus).not.toHaveBeenCalled()
    })

    it('logs instead of rejecting when the order cannot be marked as failed', async () => {
      vi.mocked(OrderRepository.updateStatus).mockRejectedValueOnce(new Error('database unavailable'))
      const job = makeFailedJob({ orderId: 'order-1', productId: 'prod-1', userId: 'user-1' })

      await expect(handleJobFailure(job as never, new Error('provider down'))).resolves.toBeUndefined()

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('could not mark order order-1 as FAILED'),
        'database unavailable'
      )
    })
  })
})