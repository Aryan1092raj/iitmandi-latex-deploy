import { postJSON } from '@/infrastructure/fetch-json'
import { CompileResponseData } from '@ol-types/compile'

export type ImportCheck = {
  // unknown: the compile did not run, for instance because the server is busy
  compile: 'success' | 'failure' | 'unknown'
  // set when the document needed another compiler than the project had
  compiler?: string
  missingFonts: string[]
}

const FAILURES = [
  'failure',
  'timedout',
  'validation-problems',
  'project-too-large',
]

const MISSING_FONT = /The font "([^"]+)" cannot be found/

// Compiles a project for the first time, and reads the result and the log.
export async function checkImportedProject(
  projectId: string,
  signal: AbortSignal
): Promise<ImportCheck> {
  let data: CompileResponseData
  try {
    data = await postJSON(`/project/${projectId}/compile`, {
      body: {
        check: 'silent',
        draft: false,
        incrementalCompilesEnabled: true,
      },
      signal,
    })
  } catch {
    return { compile: 'unknown', missingFonts: [] }
  }
  const failed = FAILURES.includes(data.status)
  if (data.status !== 'success' && !failed) {
    return { compile: 'unknown', missingFonts: [] }
  }
  return {
    compile: failed ? 'failure' : 'success',
    compiler: data.engineSwitch?.to,
    missingFonts: await findMissingFonts(data, signal),
  }
}

// XeLaTeX and LuaLaTeX name each font that a document asks for and the server
// does not have. The PDF can still come out, in another font.
async function findMissingFonts(
  data: CompileResponseData,
  signal: AbortSignal
) {
  try {
    const { handleLogFiles } =
      await import('@/features/pdf-preview/util/output-files')
    const logFiles = new Map(
      data.outputFiles
        .filter(file => file.path === 'output.log')
        .map(file => [file.path, file])
    )
    const { logEntries } = await handleLogFiles(logFiles as any, data, signal)
    const fonts = logEntries.errors.flatMap(
      ({ message }) => message?.match(MISSING_FONT)?.[1] ?? []
    )
    return [...new Set(fonts)]
  } catch {
    return []
  }
}
