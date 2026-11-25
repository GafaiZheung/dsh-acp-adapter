import { pathToFileURL } from 'node:url'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { AcpInitializeResult, AcpPromptBlock } from './acp/types'
import { BridgeError } from './errors'

export type AttachmentFace = Pick<AttachmentStore, 'readImageRequest' | 'readFileStream' | 'fileHostPath'>

const MAX_PROMPT_BYTES = 7 * 1024 * 1024
const MAX_EMBEDDED_BYTES = 4 * 1024 * 1024

export async function acpPromptBlocks(
  content: readonly ContentBlock[],
  store: AttachmentFace,
  capabilities: AcpInitializeResult['promptCapabilities'],
  signal: AbortSignal,
): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = []
  let bytes = 0
  for (const block of content) {
    signal.throwIfAborted()
    let outgoing: AcpPromptBlock
    if (block.type === 'text') {
      if (block.text.trim() === '') continue
      outgoing = { type: 'text', text: block.text }
    } else if (block.type === 'image') {
      if (!capabilities?.image || block.offloaded) {
        throw new BridgeError('ACP_UNSUPPORTED_CONTENT', 'This ACP backend cannot receive this image')
      }
      const image = await store.readImageRequest(block.attachment, {
        width: block.attachment.width,
        height: block.attachment.height,
        maxBytes: MAX_EMBEDDED_BYTES,
      }, signal)
      if (image.data.byteLength > MAX_EMBEDDED_BYTES) {
        throw new BridgeError('ACP_UNSUPPORTED_CONTENT', 'The image exceeds the ACP attachment size limit')
      }
      outgoing = { type: 'image', mimeType: image.mediaType, data: Buffer.from(image.data).toString('base64') }
    } else if (block.type === 'file') {
      const { attachment } = block
      const path = store.fileHostPath(attachment)
      if (capabilities?.embeddedContext && attachment.bytes <= MAX_EMBEDDED_BYTES) {
        const chunks: Uint8Array[] = []
        let length = 0
        for await (const chunk of store.readFileStream(attachment, signal)) {
          length += chunk.byteLength
          if (length > MAX_EMBEDDED_BYTES) throw new BridgeError('ACP_UNSUPPORTED_CONTENT', 'The file exceeds the ACP attachment size limit')
          chunks.push(chunk)
        }
        const data = Buffer.concat(chunks, length)
        const uri = 'attachment:///' + encodeURIComponent(attachment.name)
        let text: string | undefined
        if (!data.includes(0)) {
          try { text = new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { /* binary file */ }
        }
        outgoing = { type: 'resource', resource: text === undefined
          ? { uri, blob: data.toString('base64'), mimeType: 'application/octet-stream' }
          : { uri, text, mimeType: 'text/plain' } }
      } else if (path !== undefined) {
        outgoing = { type: 'resource_link', uri: pathToFileURL(path).href, name: attachment.name, size: attachment.bytes }
      } else {
        throw new BridgeError('ACP_UNSUPPORTED_CONTENT', `This ACP backend cannot access the attachment "${attachment.name}"`)
      }
    } else {
      continue
    }
    bytes += Buffer.byteLength(JSON.stringify(outgoing)) + 1
    if (bytes > MAX_PROMPT_BYTES) throw new BridgeError('ACP_UNSUPPORTED_CONTENT', 'The ACP message exceeds the total size limit')
    blocks.push(outgoing)
  }
  if (blocks.length === 0) throw new BridgeError('ACP_EMPTY_PROMPT', 'ACP prompt has no sendable content')
  return blocks
}
