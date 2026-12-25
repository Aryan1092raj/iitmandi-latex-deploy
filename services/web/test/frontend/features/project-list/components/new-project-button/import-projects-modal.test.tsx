import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect } from 'chai'
import { Blob } from 'node:buffer'
import fetchMock from 'fetch-mock'
import sinon from 'sinon'
import ImportFromOverleafModal from '../../../../../../frontend/js/features/project-list/components/new-project-button/import-from-overleaf-modal'
import { SplitTestProvider } from '@/shared/context/split-test-context'
import { UserSettingsProvider } from '@/shared/context/user-settings-context'
import { location } from '@/shared/components/location'
import getMeta from '@/utils/meta'
import { buildZip, projectZip, zipFile } from '../../helpers/multi-project-zip'

const UPLOAD_URL = '/project/new/upload'
const COMPILE_URL = 'express:/project/:id/compile'
const MB = 1024 * 1024

type FakeRequest = {
  url: string
  requestBody?: unknown
  respond(status: number, headers: Record<string, string>, body: string): void
}

type FakeXhr = {
  onCreate: (request: FakeRequest) => void
  restore(): void
}

describe('importing a .zip file of several projects', function () {
  let maxUploadSize: number
  let reload: sinon.SinonStub

  beforeEach(function () {
    maxUploadSize = getMeta('ol-ExposedSettings').maxUploadSize
    getMeta('ol-ExposedSettings').maxUploadSize = MB
    window.metaAttributesCache.set('ol-csrfToken', 'csrf-token')
    reload = sinon.stub(location, 'reload')
    fetchMock.post(COMPILE_URL, { status: 'success', outputFiles: [] })
  })

  afterEach(function () {
    getMeta('ol-ExposedSettings').maxUploadSize = maxUploadSize
    window.metaAttributesCache.delete('ol-csrfToken')
    reload.restore()
    fetchMock.removeRoutes().clearHistory()
  })

  async function chooseFile(file: File) {
    // As on the page, hiding the dialog removes it
    const onHide = sinon.stub().callsFake(() => unmount())
    const openProject = sinon.stub()
    const { unmount } = render(
      <SplitTestProvider>
        <UserSettingsProvider>
          <ImportFromOverleafModal onHide={onHide} openProject={openProject} />
        </UserSettingsProvider>
      </SplitTestProvider>
    )
    const input = await waitFor(() => {
      const element = document.querySelector('input[type="file"]')
      expect(element).not.to.equal(null)
      return element!
    })
    fireEvent.change(input, { target: { files: [file] } })
    return { onHide, openProject }
  }

  // Answers the uploads in order, and records the names they were sent with
  function answerUploads(
    ...answers: { status: number; body: object | string }[]
  ) {
    const names: string[] = []
    fetchMock.post(UPLOAD_URL, ({ options }: any) => {
      const name = options.body.get('name')
      names.push(Buffer.from(name, 'base64').toString())
      return answers[names.length - 1]
    })
    return names
  }

  const created = (id: string) => ({
    status: 200,
    body: { success: true, project_id: id },
  })

  it('creates one project per zip and links to each', async function () {
    const names = answerUploads(created('id-1'), created('id-2'))
    const { onHide, openProject } = await chooseFile(
      zipFile(
        await buildZip([
          { name: 'Thesis.zip', content: await projectZip('one') },
          { name: 'Thesis.zip', content: await projectZip('two') },
        ])
      )
    )

    await screen.findByText('Created 2 of 2 projects.')
    expect(names).to.deep.equal(['Thesis.zip', 'Thesis.zip'])
    const links = screen.getAllByRole('link', { name: /Thesis/ })
    expect(links.map(link => link.getAttribute('href'))).to.deep.equal([
      '/project/id-1',
      '/project/id-2',
    ])
    const { options } = fetchMock.callHistory.calls(UPLOAD_URL)[0]
    expect(options.headers).to.include({ 'x-csrf-token': 'csrf-token' })
    expect(openProject).not.to.have.been.called

    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onHide).to.have.been.calledOnce
    expect(reload).to.have.been.calledOnce
  })

  it('skips an unchanged project and links to the existing one', async function () {
    answerUploads(
      {
        status: 200,
        body: { success: true, project_id: 'old-id', unchanged: true },
      },
      created('id-2')
    )
    await chooseFile(
      zipFile(
        await buildZip([
          { name: 'Same.zip', content: await projectZip('one') },
          { name: 'Edited.zip', content: await projectZip('two') },
        ])
      )
    )

    await screen.findByText('The first compile made a PDF.')
    screen.getByText('Created 1 of 2 projects.')
    screen.getByText(/Its files are the same as in an earlier import/)
    const link = screen.getByRole('link', { name: 'Same' })
    expect(link.getAttribute('href')).to.equal('/project/old-id')
    // Only the new project is compiled
    const compiles = fetchMock.callHistory.calls(COMPILE_URL)
    expect(compiles).to.have.length(1)
    expect(compiles[0].url).to.match(/\/project\/id-2\/compile$/)
    // The second upload names the project that the first one matched
    expect(
      fetchMock.callHistory
        .calls(UPLOAD_URL)
        .map(({ options }: any) => options.body.get('importedProjectIds'))
    ).to.deep.equal(['', 'old-id'])
  })

  it('compiles the new projects one at a time and shows the checks', async function () {
    fetchMock.removeRoutes()
    answerUploads(
      {
        status: 200,
        body: {
          success: true,
          project_id: 'id-1',
          mainFile: 'thesis.tex',
          compiler: 'pdflatex',
        },
      },
      created('id-2'),
      created('id-3')
    )
    let finishFirst: (response: object) => void
    fetchMock.post(
      'end:/project/id-1/compile',
      new Promise<object>(resolve => {
        finishFirst = resolve
      })
    )
    fetchMock.post('end:/project/id-2/compile', {
      status: 'failure',
      outputFiles: [],
    })
    fetchMock.post('end:/project/id-3/compile', 429)
    // The Response of the tests has no web stream
    const log = Object.defineProperty(new Response(), 'body', {
      value: new Blob([
        [
          'This is XeTeX',
          '! Package fontspec Error: ',
          '(fontspec)                The font "Nofont Sans" cannot be found; this may',
          '(fontspec)                be but usually is not a fontspec bug.',
          '',
          'For immediate help type H <return>.',
          ' ...                                              ',
          '',
          'l.4 \\setmainfont{Nofont Sans}',
          '',
        ].join('\n'),
      ]).stream(),
    })
    log.clone = () => log
    fetchMock.get('end:/output.log', log)
    await chooseFile(
      zipFile(
        await buildZip([
          { name: 'One.zip', content: await projectZip('one') },
          { name: 'Two.zip', content: await projectZip('two') },
          { name: 'Three.zip', content: await projectZip('three') },
        ])
      )
    )

    await screen.findByText('Compiling…')
    screen.getByText('Main file: thesis.tex')
    // The uploads do not wait for the compile. Once they are done the dialog can be closed
    await screen.findByRole('button', { name: 'Done' })
    screen.getByText(/Compiling the new projects one at a time/)
    expect(fetchMock.callHistory.calls(/compile$/)).to.have.length(1)

    finishFirst!({
      status: 'success',
      engineSwitch: { from: 'pdflatex', to: 'xelatex' },
      outputFiles: [{ path: 'output.log', url: '/output.log' }],
    })
    await screen.findByText('The first compile made a PDF.')
    screen.getByText('Compiler: XeLaTeX')
    screen.getByText(/Fonts not found here: Nofont Sans\./)
    await screen.findByText(/The first compile failed/)
    // A busy server says nothing about the project
    await screen.findByText(/could not be checked/)
    expect(screen.queryByText(/Compiling the new projects/)).to.equal(null)
  })

  it('compiles a new project while the next one uploads', async function () {
    let finishUpload: (response: object) => void
    const secondUpload = new Promise<object>(resolve => {
      finishUpload = resolve
    })
    let uploads = 0
    fetchMock.post(UPLOAD_URL, () =>
      uploads++ === 0 ? created('id-1') : secondUpload
    )
    await chooseFile(
      zipFile(
        await buildZip([
          { name: 'One.zip', content: await projectZip('one') },
          { name: 'Two.zip', content: await projectZip('two') },
        ])
      )
    )

    await screen.findByText('The first compile made a PDF.')
    screen.getByText('Created 1 of 2 projects.')
    screen.getByText('Importing')

    finishUpload!(created('id-2'))
    await screen.findByText('Created 2 of 2 projects.')
  })

  it('carries on after a project fails, and gives the reason', async function () {
    const names = answerUploads(
      {
        status: 422,
        body: { success: false, error: 'Zip doesn’t contain any file' },
      },
      created('id-2')
    )
    await chooseFile(
      zipFile(
        await buildZip([
          { name: 'Empty.zip', content: await buildZip([]) },
          { name: 'Huge.zip', content: Buffer.alloc(MB + 1) },
          { name: 'Good.zip', content: await projectZip() },
        ])
      )
    )

    await screen.findByText('Created 1 of 3 projects.')
    screen.getByText('Zip doesn’t contain any file')
    screen.getByText(
      'This file is too large to upload. The maximum size is 1 MB.'
    )
    screen.getByRole('link', { name: /Good/ })
    // The one over the limit is not sent
    expect(names).to.deep.equal(['Empty.zip', 'Good.zip'])
  })

  it('waits and tries again when the upload limit is reached', async function () {
    const names = answerUploads(
      { status: 429, body: 'Rate limit reached' },
      created('id-1')
    )
    const file = zipFile(
      await buildZip([{ name: 'Thesis.zip', content: await projectZip() }])
    )
    // Hold back only the one-minute wait; other timers run as usual
    const { setTimeout: realSetTimeout } = globalThis
    let endWait: (() => void) | undefined
    const timeouts = sinon.stub(globalThis, 'setTimeout').callsFake(((
      callback: () => void,
      ms?: number,
      ...args: any[]
    ) => {
      if (ms !== 60_000) return realSetTimeout(callback, ms, ...args)
      endWait = callback
      return 0
    }) as any)
    try {
      await chooseFile(file)
      await screen.findByText(/Waiting for the upload limit to reset/)
      expect(names).to.have.length(1)
      endWait!()
      await screen.findByText('Created 1 of 1 projects.')
      expect(names).to.have.length(2)
    } finally {
      timeouts.restore()
    }
  })

  it('stops when the session has ended', async function () {
    const names = answerUploads({ status: 403, body: 'Forbidden' })
    await chooseFile(
      zipFile(
        await buildZip([
          { name: 'One.zip', content: await projectZip() },
          { name: 'Two.zip', content: await projectZip() },
        ])
      )
    )

    await screen.findByRole('button', { name: 'Done' })
    screen.getByText('Created 0 of 2 projects.')
    expect(screen.getAllByText('Your session has ended')).to.have.length(2)
    expect(names).to.deep.equal(['One.zip'])
  })

  it('stops uploading when the dialog is closed', async function () {
    let signal: AbortSignal | undefined
    fetchMock.post(UPLOAD_URL, ({ options }: any) => {
      signal = options.signal
      return new Promise(() => {})
    })
    await chooseFile(
      zipFile(
        await buildZip([{ name: 'One.zip', content: await projectZip() }])
      )
    )
    await waitFor(() => expect(signal).to.exist)

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))

    expect(signal!.aborted).to.equal(true)
    // The project may have been created all the same
    expect(reload).to.have.been.calledOnce
  })

  it('refuses a file with too many projects', async function () {
    const content = await projectZip()
    await chooseFile(
      zipFile(
        await buildZip(
          Array.from({ length: 101 }, (_, i) => ({
            name: `${i}.zip`,
            content,
          }))
        )
      )
    )

    await screen.findByText(/more than 100 projects/)
    expect(fetchMock.callHistory.calls(UPLOAD_URL)).to.have.length(0)
  })

  it('refuses a file whose projects are too large together', async function () {
    const content = Buffer.alloc(MB)
    await chooseFile(
      zipFile(
        await buildZip(
          Array.from({ length: 11 }, (_, i) => ({ name: `${i}.zip`, content }))
        )
      )
    )

    await screen.findByText(/more than 10 MB/)
    expect(fetchMock.callHistory.calls(UPLOAD_URL)).to.have.length(0)
  })

  it('accepts a file over the limit for one project, if each project is under it', async function () {
    const names = answerUploads(created('id-1'), created('id-2'))
    const content = Buffer.alloc(0.75 * MB)
    await chooseFile(
      zipFile(
        await buildZip(
          [
            { name: 'One.zip', content },
            { name: 'Two.zip', content },
          ],
          { store: true }
        )
      )
    )

    await screen.findByText('Created 2 of 2 projects.')
    expect(names).to.have.length(2)
  })

  describe('with the .zip file of a single project', function () {
    let xhr: FakeXhr
    let requests: FakeRequest[]

    beforeEach(function () {
      requests = []
      // @ts-expect-error the sinon types are newer than the installed sinon
      xhr = sinon.useFakeXMLHttpRequest() as FakeXhr
      xhr.onCreate = request => requests.push(request)
    })

    afterEach(function () {
      xhr.restore()
    })

    it('uploads it and opens the project, as before', async function () {
      const { openProject } = await chooseFile(zipFile(await projectZip()))

      await waitFor(() => expect(requests[0]?.requestBody).to.exist)
      expect(requests[0].url).to.equal(UPLOAD_URL)
      requests[0].respond(
        200,
        { 'Content-Type': 'application/json' },
        JSON.stringify({ success: true, project_id: 'id-1' })
      )

      await waitFor(() => expect(openProject).to.have.been.calledWith('id-1'))
    })

    it('still refuses one over the upload limit', async function () {
      await chooseFile(
        zipFile(
          await buildZip([{ name: 'a.pdf', content: Buffer.alloc(1.5 * MB) }], {
            store: true,
          })
        )
      )

      await screen.findByText(
        'This file is too large to upload. The maximum size is 1 MB.'
      )
      expect(requests).to.have.length(0)
    })
  })
})
