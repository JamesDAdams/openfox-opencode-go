import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  ProviderTransportAdapter,
  ProviderRequestContext,
  ProviderAccessContext,
  ModelConfig,
  LLMCompletionRequest,
  LLMCompletionResponse,
  LLMStreamEvent,
  ToolCall,
  LLMMessage,
  LLMToolDefinition,
} from 'openfox/provider'
import type { OpenCodeGoAuthAdapter } from '../auth/opencode-auth.js'
import {
  type OpenCodeGoModelMeta,
  OPENCODE_GO_MODELS,
  ModelsCacheStore,
  buildGoModelsList,
  fetchLiveModelsAndBoosts,
  inferEndpoint,
} from '../models.js'

const OPENCODE_GO_BASE_URL = 'https://opencode.ai/zen/go/v1'

const LOOKAROUND_RE = /\(\?[=!]|\(\?<[=!]/

function isImageAttachment(attachment: { mimeType: string }): boolean {
  return attachment.mimeType.startsWith('image/')
}

/**
 * Images carrying a base64 data URL, ready to be sent on the wire. The host
 * resolves attachments before handing messages to the transport: for
 * vision-capable models the image data URL stays on `attachments`, and this
 * adapter is responsible for serializing it into the API-specific multimodal
 * shape. Non-image attachments are left to the host, which inlines them as
 * text in `content`.
 */
function imageDataUrls(message: LLMMessage): string[] {
  return (message.attachments ?? []).filter(isImageAttachment).map((attachment) => attachment.data)
}

function parseImageDataUrl(dataUrl: string): { mediaType: string; data: string } | undefined {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/)
  const mediaType = match?.[1]
  const data = match?.[2]
  if (!mediaType || !data) return undefined
  return { mediaType, data }
}

function toChatCompletionsContent(message: LLMMessage): string | null | Array<Record<string, unknown>> {
  const images = imageDataUrls(message)
  if (images.length === 0) return message.content === '' ? null : message.content
  const parts: Array<Record<string, unknown>> = []
  if (message.content?.trim()) parts.push({ type: 'text', text: message.content })
  for (const url of images) parts.push({ type: 'image_url', image_url: { url } })
  return parts
}

function toAnthropicContent(message: LLMMessage): string | Array<Record<string, unknown>> {
  const images = imageDataUrls(message)
  if (images.length === 0) return message.content || ''
  const blocks: Array<Record<string, unknown>> = []
  if (message.content?.trim()) blocks.push({ type: 'text', text: message.content })
  for (const url of images) {
    const parsed = parseImageDataUrl(url)
    if (!parsed) continue
    blocks.push({ type: 'image', source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data } })
  }
  return blocks.length > 0 ? blocks : message.content || ''
}

function toResponsesContent(message: LLMMessage): string | Array<Record<string, unknown>> {
  const images = imageDataUrls(message)
  if (images.length === 0) return message.content === '' ? '' : message.content
  const parts: Array<Record<string, unknown>> = []
  if (message.content?.trim()) parts.push({ type: 'input_text', text: message.content })
  for (const url of images) parts.push({ type: 'input_image', image_url: url })
  return parts
}

function sanitizeSchema(obj: unknown): unknown {
  if (Array.isArray(obj)) return obj.map(sanitizeSchema)
  if (obj && typeof obj === 'object') {
    const result: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (k === 'pattern' && typeof v === 'string' && LOOKAROUND_RE.test(v)) continue
      result[k] = sanitizeSchema(v)
    }
    return result
  }
  return obj
}

export class OpenCodeGoTransportAdapter implements ProviderTransportAdapter {
  readonly id = 'opencode-go-transport'
  private cachedModels: ModelConfig[] = []
  private readonly fetcher: typeof fetch
  private readonly configDirectory?: string
  private readonly cacheStore: ModelsCacheStore
  private knownMetaMap = new Map<string, OpenCodeGoModelMeta>()

  constructor(
    private readonly auth?: OpenCodeGoAuthAdapter,
    options: { fetcher?: typeof fetch; configDirectory?: string; cacheFilePath?: string } = {},
  ) {
    this.fetcher = options.fetcher ?? fetch
    this.configDirectory = options.configDirectory
    const cachePath =
      options.cacheFilePath ||
      (options.configDirectory
        ? join(options.configDirectory, 'plugins', 'openfox-opencode-go', 'models-cache.json')
        : undefined)
    this.cacheStore = new ModelsCacheStore(cachePath)
  }

  async resolveApiKey(context?: ProviderRequestContext): Promise<string | undefined> {
    if (context?.credentialRef && this.auth) {
      try {
        const access = await this.auth.getAccessContext(context.credentialRef)
        if (access.accessToken) return access.accessToken
      } catch {}
    }

    if (context?.providerId && this.configDirectory) {
      try {
        const configPath = join(this.configDirectory, 'config.json')
        const raw = await readFile(configPath, 'utf8')
        const data = JSON.parse(raw)
        const provider = data.providers?.find((p: any) => p.id === context.providerId)
        if (provider?.apiKey) return provider.apiKey
      } catch {}
    }

    return process.env.OPENCODE_GO_API_KEY || process.env.OPENCODE_API_KEY
  }

  async listModels(context?: ProviderRequestContext): Promise<ModelConfig[]> {
    try {
      const apiKey = await this.resolveApiKey(context)
      const { models: modelMetas, boosts } = await fetchLiveModelsAndBoosts(this.fetcher, {
        apiKey,
        cacheStore: this.cacheStore,
      })

      if (modelMetas.length > 0) {
        for (const meta of modelMetas) {
          this.knownMetaMap.set(meta.id, meta)
        }
        const modelConfigs = buildGoModelsList(modelMetas, undefined, boosts)
        this.cachedModels = modelConfigs
        return modelConfigs
      }
    } catch {
      // Network call failed, attempt cache fallback
    }

    // Try loading from disk cache
    try {
      const cached = await this.cacheStore.load()
      if (cached?.models && cached.models.length > 0) {
        for (const meta of cached.models) {
          this.knownMetaMap.set(meta.id, meta)
        }
        const boosts = new Map<string, number>()
        if (cached.boosts) {
          for (const [k, v] of Object.entries(cached.boosts)) {
            boosts.set(k, v)
          }
        }
        const modelConfigs = buildGoModelsList(cached.models, undefined, boosts)
        this.cachedModels = modelConfigs
        return modelConfigs
      }
    } catch {}

    if (this.cachedModels.length > 0) {
      return this.cachedModels
    }

    // Fallback seed list
    return buildGoModelsList(OPENCODE_GO_MODELS)
  }

  async complete(request: LLMCompletionRequest, context: ProviderRequestContext): Promise<LLMCompletionResponse> {
    let result: LLMCompletionResponse | undefined
    for await (const event of this.stream(request, context)) {
      if (event.type === 'done') result = event.response
      if (event.type === 'error') throw new Error(event.error)
    }
    if (!result) throw new Error('OpenCode Go response completed without a final response')
    return result
  }

  async *stream(request: LLMCompletionRequest, context: ProviderRequestContext): AsyncIterable<LLMStreamEvent> {
    const apiKey = await this.resolveApiKey(context)
    const headers: Record<string, string> = {
      'User-Agent': 'OpenFox',
      'x-opencode-session': 'openfox',
    }

    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`
    }

    const access: ProviderAccessContext = {
      accessToken: apiKey,
      headers,
    }

    const model = context.model || 'qwen3.8-flash'
    const meta = this.knownMetaMap.get(model)
    const endpoint = meta?.endpoint || inferEndpoint(model)

    try {
      if (endpoint === '/messages') {
        yield* this.streamMessages(request, access, model)
      } else if (endpoint === '/responses') {
        yield* this.streamResponses(request, access, model)
      } else {
        yield* this.streamChatCompletions(request, access, model)
      }
    } catch (error: any) {
      if (request.signal?.aborted) {
        yield { type: 'error', error: 'Request aborted' }
        return
      }
      yield { type: 'error', error: error.message || String(error) }
    }
  }

  private async *streamChatCompletions(
    request: LLMCompletionRequest,
    access: ProviderAccessContext,
    model: string,
  ): AsyncIterable<LLMStreamEvent> {
    const convertMessage = (m: LLMMessage) => {
      const base: Record<string, unknown> = {
        role: m.role,
        content:
          m.role === 'user' || (m.role === 'tool' && imageDataUrls(m).length > 0)
            ? toChatCompletionsContent(m)
            : m.role === 'tool'
              ? (m.content ?? '')
              : m.content === '' ? null : m.content,
      }
      if (m.role === 'assistant' && m.toolCalls?.length) {
        base.tool_calls = m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
        }))
      }
      if (m.role === 'tool' && m.toolCallId) {
        base.tool_call_id = m.toolCallId
      }
      if (m.name) base.name = m.name
      return base
    }

    const body: Record<string, unknown> = {
      model,
      messages: request.messages.map(convertMessage),
      stream: true,
      temperature: request.temperature,
      max_tokens: request.maxTokens,
    }
    if (request.tools?.length) {
      body.tools = request.tools.map((t: LLMToolDefinition) => ({
        type: 'function',
        function: {
          name: t.function.name,
          description: t.function.description,
          parameters: sanitizeSchema(t.function.parameters),
        },
      }))
    }
    if (request.toolChoice) body.tool_choice = request.toolChoice
    if (request.reasoningEffort) body.reasoning_effort = request.reasoningEffort

    const res = await this.fetcher(`${OPENCODE_GO_BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...access.headers,
      },
      body: JSON.stringify(body),
      signal: request.signal,
    })

    if (!res.ok) {
      const errorDetail = await res.text()
      yield { type: 'error', error: `OpenCode Go API error (${res.status}): ${errorDetail}` }
      return
    }

    if (!res.body) {
      yield { type: 'error', error: 'Response body is empty' }
      return
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let fullContent = ''
    let fullThinking = ''
    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>()
    let finishReason: LLMCompletionResponse['finishReason'] = 'stop'
    let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    let responseId = 'opencode-go-' + crypto.randomUUID()

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          const cleaned = line.trim()
          if (!cleaned) continue
          if (cleaned === 'data: [DONE]') continue

          if (cleaned.startsWith('data: ')) {
            const dataStr = cleaned.slice(6)
            try {
              const parsed = JSON.parse(dataStr) as {
                id?: string
                usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }
                choices?: Array<{
                  finish_reason?: string | null
                  delta?: {
                    content?: string | null
                    reasoning_content?: string | null
                    reasoning?: string | null
                    thinking?: string | null
                    tool_calls?: Array<{
                      index: number
                      id?: string
                      function?: { name?: string; arguments?: string }
                    }>
                  }
                }>
              }

              if (parsed.id) responseId = parsed.id
              if (parsed.usage) {
                usage = {
                  promptTokens: parsed.usage.prompt_tokens ?? 0,
                  completionTokens: parsed.usage.completion_tokens ?? 0,
                  totalTokens: parsed.usage.total_tokens ?? 0,
                }
              }

              const choice = parsed.choices?.[0]
              if (!choice) continue

              if (choice.finish_reason) {
                switch (choice.finish_reason) {
                  case 'stop': finishReason = 'stop'; break
                  case 'tool_calls': finishReason = 'tool_calls'; break
                  case 'length': finishReason = 'length'; break
                  case 'content_filter': finishReason = 'content_filter'; break
                }
              }

              const delta = choice.delta
              if (!delta) continue

              const thinking = delta.reasoning_content || delta.reasoning || delta.thinking
              if (thinking) {
                fullThinking += thinking
                yield { type: 'thinking_delta', content: thinking }
              }

              if (delta.content) {
                fullContent += delta.content
                yield { type: 'text_delta', content: delta.content }
              }

              if (delta.tool_calls) {
                for (const tc of delta.tool_calls) {
                  const existing = toolCalls.get(tc.index)
                  if (!existing) {
                    toolCalls.set(tc.index, {
                      id: tc.id ?? '',
                      name: tc.function?.name ?? '',
                      arguments: tc.function?.arguments ?? '',
                    })
                  } else {
                    if (tc.id) existing.id = tc.id
                    if (tc.function?.name) existing.name += tc.function.name
                    if (tc.function?.arguments) existing.arguments += tc.function.arguments
                  }

                  yield {
                    type: 'tool_call_delta',
                    index: tc.index,
                    ...(tc.id ? { id: tc.id } : {}),
                    ...(tc.function?.name ? { name: tc.function.name } : {}),
                    ...(tc.function?.arguments ? { arguments: tc.function.arguments } : {})
                  }
                }
              }
            } catch {
              // Ignore parse errors on chunk boundaries
            }
          }
        }
      }
    } finally {
      reader.releaseLock()
    }

    const parsedToolCalls: ToolCall[] = []
    for (const [, tc] of toolCalls) {
      try {
        parsedToolCalls.push({
          id: tc.id,
          name: tc.name,
          arguments: JSON.parse(tc.arguments) as Record<string, unknown>,
        })
      } catch (error) {
        parsedToolCalls.push({
          id: tc.id,
          name: tc.name,
          arguments: {},
          parseError: error instanceof Error ? error.message : 'Unknown JSON parse error',
          rawArguments: tc.arguments,
        })
      }
    }

    yield {
      type: 'done',
      response: {
        id: responseId,
        content: fullContent,
        ...(fullThinking && { thinkingContent: fullThinking }),
        ...(parsedToolCalls.length > 0 && { toolCalls: parsedToolCalls }),
        finishReason,
        usage,
      },
    }
  }

  private async *streamMessages(
    request: LLMCompletionRequest,
    access: ProviderAccessContext,
    model: string,
  ): AsyncIterable<LLMStreamEvent> {
    const systemMessages: string[] = []
    const anthropicMessages: any[] = []

    for (const m of request.messages) {
      if (m.role === 'system') {
        if (m.content) systemMessages.push(m.content)
      } else if (m.role === 'tool') {
        anthropicMessages.push({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: m.toolCallId,
              content: toAnthropicContent(m),
            },
          ],
        })
      } else if (m.role === 'assistant') {
        const contentBlocks: any[] = []
        if (m.content) {
          contentBlocks.push({ type: 'text', text: m.content })
        }
        if (m.toolCalls?.length) {
          for (const tc of m.toolCalls) {
            contentBlocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: tc.arguments,
            })
          }
        }
        anthropicMessages.push({
          role: 'assistant',
          content: contentBlocks.length === 1 && contentBlocks[0].type === 'text'
            ? contentBlocks[0].text
            : contentBlocks,
        })
      } else {
        anthropicMessages.push({
          role: 'user',
          content: toAnthropicContent(m),
        })
      }
    }

    const body: Record<string, unknown> = {
      model,
      messages: anthropicMessages,
      max_tokens: request.maxTokens ?? 4096,
      stream: true,
    }

    if (systemMessages.length > 0) {
      body.system = systemMessages.join('\n\n')
    }
    if (request.temperature !== undefined) {
      body.temperature = request.temperature
    }

    if (request.tools?.length) {
      body.tools = request.tools.map((t: LLMToolDefinition) => ({
        name: t.function.name,
        description: t.function.description,
        input_schema: sanitizeSchema(t.function.parameters),
      }))
    }

    const res = await this.fetcher(`${OPENCODE_GO_BASE_URL}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...access.headers,
      },
      body: JSON.stringify(body),
      signal: request.signal,
    })

    if (!res.ok) {
      const errorDetail = await res.text()
      yield { type: 'error', error: `OpenCode Go Messages API error (${res.status}): ${errorDetail}` }
      return
    }

    if (!res.body) {
      yield { type: 'error', error: 'Response body is empty' }
      return
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let fullContent = ''
    let fullThinking = ''
    let responseId = 'opencode-go-msg-' + crypto.randomUUID()
    let finishReason: LLMCompletionResponse['finishReason'] = 'stop'
    let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

    const toolCalls = new Map<number, { id: string; name: string; arguments: string }>()
    let currentBlockIndex = 0
    let currentBlockType = ''

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          const cleaned = line.trim()
          if (!cleaned) continue

          if (cleaned.startsWith('data: ')) {
            const dataStr = cleaned.slice(6)
            try {
              const data = JSON.parse(dataStr)

              if (data.type === 'message_start' && data.message) {
                if (data.message.id) responseId = data.message.id
                if (data.message.usage) {
                  usage.promptTokens = data.message.usage.input_tokens || 0
                }
              } else if (data.type === 'content_block_start') {
                currentBlockIndex = data.index ?? currentBlockIndex
                currentBlockType = data.content_block?.type || ''
                if (currentBlockType === 'tool_use') {
                  toolCalls.set(currentBlockIndex, {
                    id: data.content_block.id || '',
                    name: data.content_block.name || '',
                    arguments: '',
                  })
                }
              } else if (data.type === 'content_block_delta') {
                const delta = data.delta
                if (delta) {
                  if (delta.type === 'text_delta' && delta.text) {
                    fullContent += delta.text
                    yield { type: 'text_delta', content: delta.text }
                  } else if (delta.type === 'thinking_delta' && delta.thinking) {
                    fullThinking += delta.thinking
                    yield { type: 'thinking_delta', content: delta.thinking }
                  } else if (delta.type === 'input_json_delta' && delta.partial_json) {
                    const existing = toolCalls.get(data.index ?? currentBlockIndex)
                    if (existing) {
                      existing.arguments += delta.partial_json
                      yield {
                        type: 'tool_call_delta',
                        index: data.index ?? currentBlockIndex,
                        arguments: delta.partial_json,
                      }
                    }
                  }
                }
              } else if (data.type === 'message_delta') {
                if (data.delta?.stop_reason) {
                  if (data.delta.stop_reason === 'tool_use') finishReason = 'tool_calls'
                  else if (data.delta.stop_reason === 'max_tokens') finishReason = 'length'
                  else finishReason = 'stop'
                }
                if (data.usage) {
                  usage.completionTokens = data.usage.output_tokens || 0
                  usage.totalTokens = usage.promptTokens + usage.completionTokens
                }
              }
            } catch {
              // Ignore parse errors on chunks
            }
          }
        }
      }
    } finally {
      reader.releaseLock()
    }

    const parsedToolCalls: ToolCall[] = []
    for (const [, tc] of toolCalls) {
      try {
        parsedToolCalls.push({
          id: tc.id,
          name: tc.name,
          arguments: tc.arguments ? (JSON.parse(tc.arguments) as Record<string, unknown>) : {},
        })
      } catch (error) {
        parsedToolCalls.push({
          id: tc.id,
          name: tc.name,
          arguments: {},
          parseError: error instanceof Error ? error.message : 'Unknown JSON parse error',
          rawArguments: tc.arguments,
        })
      }
    }

    yield {
      type: 'done',
      response: {
        id: responseId,
        content: fullContent,
        ...(fullThinking && { thinkingContent: fullThinking }),
        ...(parsedToolCalls.length > 0 && { toolCalls: parsedToolCalls }),
        finishReason,
        usage,
      },
    }
  }

  private async *streamResponses(
    request: LLMCompletionRequest,
    access: ProviderAccessContext,
    model: string,
  ): AsyncIterable<LLMStreamEvent> {
    const input: any[] = []
    for (const m of request.messages) {
      if (m.role === 'assistant' && !m.content && m.toolCalls?.length) continue
      if (m.role === 'tool' && imageDataUrls(m).length > 0) {
        input.push({ role: 'user', content: toResponsesContent(m) })
      } else if (m.role === 'tool') {
        input.push({
          role: 'user',
          content: `[Tool result for ${(m.toolCallId || '').slice(0, 64)}]: ${m.content || ''}`,
        })
      } else {
        const msg: any = { role: m.role, content: m.role === 'user' ? toResponsesContent(m) : m.content === '' ? '' : m.content }
        if (m.name) msg.name = m.name
        input.push(msg)
      }
    }

    const body: Record<string, unknown> = {
      model,
      input,
      max_output_tokens: request.maxTokens ?? 100000,
      stream: true,
    }
    if (request.temperature !== undefined) body.temperature = request.temperature
    if (request.tools?.length) {
      body.tools = request.tools.map((t: LLMToolDefinition) => ({
        type: 'function',
        name: t.function.name,
        description: t.function.description,
        parameters: sanitizeSchema(t.function.parameters),
      }))
    }
    if (request.toolChoice) body.tool_choice = request.toolChoice
    if (request.reasoningEffort) body.reasoning_effort = request.reasoningEffort

    const res = await this.fetcher(`${OPENCODE_GO_BASE_URL}/responses`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...access.headers,
      },
      body: JSON.stringify(body),
      signal: request.signal,
    })

    if (!res.ok) {
      const errorDetail = await res.text()
      yield { type: 'error', error: `OpenCode Go Responses API error (${res.status}): ${errorDetail}` }
      return
    }

    if (!res.body) {
      yield { type: 'error', error: 'Response body is empty' }
      return
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let fullContent = ''
    let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
    let responseId = 'opencode-go-resp-' + crypto.randomUUID()
    const toolCalls = new Map<string, { id: string; name: string; arguments: string }>()
    let pendingToolId = ''
    let pendingToolName = ''
    let pendingToolArgs = ''
    let toolCallIdx = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() || ''

        for (const line of lines) {
          const cleaned = line.trim()
          if (!cleaned || cleaned.startsWith('event: ')) continue

          if (cleaned.startsWith('data: ')) {
            const dataStr = cleaned.slice(6)
            try {
              const d = JSON.parse(dataStr)

              if (d.response?.id) responseId = d.response.id
              if (d.type === 'response.output_text.delta' && d.delta) {
                fullContent += d.delta
                yield { type: 'text_delta', content: d.delta }
              } else if (d.type === 'response.output_item.added' && d.item?.type === 'function_call') {
                pendingToolId = d.item.id || `tc-${toolCallIdx}`
                pendingToolName = d.item.name || ''
                pendingToolArgs = ''
              } else if (d.type === 'response.function_call_arguments.delta' && d.delta) {
                pendingToolArgs += d.delta
                yield {
                  type: 'tool_call_delta',
                  index: toolCallIdx,
                  arguments: d.delta,
                }
              } else if (d.type === 'response.output_item.done' && d.item?.type === 'function_call') {
                const id = d.item.id || pendingToolId
                toolCalls.set(id, {
                  id,
                  name: d.item.name || pendingToolName,
                  arguments: d.item.arguments || pendingToolArgs,
                })
                pendingToolId = ''
                pendingToolName = ''
                pendingToolArgs = ''
                toolCallIdx++
              } else if (d.type === 'response.completed') {
                const resp = d.response || d
                if (resp.usage) {
                  usage = {
                    promptTokens: resp.usage.input_tokens || 0,
                    completionTokens: resp.usage.output_tokens || 0,
                    totalTokens: (resp.usage.input_tokens || 0) + (resp.usage.output_tokens || 0),
                  }
                }
              }
            } catch {
              // Ignore json parse error
            }
          }
        }
      }
    } finally {
      reader.releaseLock()
    }

    const parsedToolCalls: ToolCall[] = []
    for (const [, tc] of toolCalls) {
      try {
        parsedToolCalls.push({
          id: tc.id,
          name: tc.name,
          arguments: JSON.parse(tc.arguments) as Record<string, unknown>,
        })
      } catch (error) {
        parsedToolCalls.push({
          id: tc.id,
          name: tc.name,
          arguments: {},
          parseError: error instanceof Error ? error.message : 'Unknown JSON parse error',
          rawArguments: tc.arguments,
        })
      }
    }

    yield {
      type: 'done',
      response: {
        id: responseId,
        content: fullContent,
        ...(parsedToolCalls.length > 0 && { toolCalls: parsedToolCalls }),
        finishReason: parsedToolCalls.length > 0 ? 'tool_calls' : 'stop',
        usage,
      },
    }
  }
}
