// Best-effort redaction for text that leaves its original record, such as a
// diagnostic preview or the app log. It can miss private details.
const sensitiveAssignment = /\b[\w-]*(?:authorization|api[ _-]?key|token|password|passwd|secret|credentials?|cookie|private[ _-]?key|access[ _-]?key)[\w-]*\s*["']?\s*[:=]/i
const sensitiveValue = /\b(?:bearer|basic\s+[a-z0-9+/=]{8,}|sk-[a-z0-9]|gh[pousr]_|github_pat_|akia[0-9a-z])|(?:^|\s)--(?:token|password|secret|api-key)\b/i

export function redactedLines(value) {
  return String(value || '')
    .replace(/\x1b\][^\x07\r\n]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x09\x0b-\x0c\x0e-\x1f\x7f-\x9f‪-‮⁦-⁩]/g, '')
    .split(/\r?\n/)
    .map(line => {
      if (/-----BEGIN|-----END/.test(line) || sensitiveAssignment.test(line) || sensitiveValue.test(line)) return '[redacted]'
      return line.replace(/(?:https?|ssh|file):\/\/[^\s"'<>]+/gi, '[address]')
        .replace(/["'](?:[a-z]:[\\/]|\\\\|\/)[^"'\r\n]+["']/gi, '[local path]')
        .replace(/(?<!\w)(?:[a-z]:[\\/]|\\\\)[^\r\n"'<>]+/gi, '[local path]')
        .replace(/(?<![\w/])\/(?:[^\s"'<>/]+\/)+[^\s"'<>]*/g, '[local path]')
        .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, '[email]')
        .replace(/[\w+/=-]{32,}/g, '[redacted]')
        .trim()
    })
    .filter(Boolean)
}

export const firstLine = (value, length = 180) => redactedLines(value)[0]?.slice(0, length) || ''

// A command's arguments for display. The value after a credential flag is hidden.
export function safeCommand(command) {
  let hideNext = false
  return command.map(arg => {
    const hide = hideNext
    hideNext = /^--?(?:token|password|passwd|secret|api[-_]?key|credential|authorization)$/i.test(arg)
    return hide ? '[redacted]' : firstLine(arg, 150)
  })
}

export function safeOutput(value, { lines = 5, width = 140, length = 650 } = {}) {
  let inKey = false
  const safe = String(value || '').split(/\r?\n/).flatMap(line => {
    if (/-----BEGIN /.test(line)) { inKey = true; return ['[redacted]'] }
    if (/-----END /.test(line)) { inKey = false; return [] }
    return inKey ? [] : [line]
  })
  return redactedLines(safe.join('\n')).slice(-lines).map(line => line.slice(0, width)).join('\n').slice(0, length)
}
