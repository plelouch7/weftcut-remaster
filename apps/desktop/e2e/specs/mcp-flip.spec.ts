import { test, expect } from '@playwright/test'
import { launchApp } from './helpers/driver'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

test('the shipped skill reads over MCP with no project open, as the instructions point', async () => {
  const { app, page } = await launchApp()
  try {
    const connect = await page.evaluate(() => (window as any).api.mcp.getInfo()) as { url: string; bearer_token: string }
    const transport = new StreamableHTTPClientTransport(new URL(connect.url), { requestInit: { headers: { Authorization: `Bearer ${connect.bearer_token}` } } })
    const client = new Client({ name: 'e2e', version: '0.0.0' })
    await client.connect(transport)
    try {
      const { resources } = await client.listResources()
      expect(resources.filter(r => r.uri.startsWith('skill://')).map(r => r.uri)).toEqual(['skill://weftcut/SKILL.md'])
      const read = async (uri: string) => (await client.readResource({ uri })).contents[0] as { text?: string; blob?: string }
      const skill = (await read('skill://weftcut/SKILL.md')).text!
      // The instructions point here, and what is served carries a stamped version.
      expect(client.getInstructions()).toContain('`skill://weftcut/SKILL.md`')
      expect(skill).toMatch(/metadata:\n {2}version: '/)
      // The files SKILL.md names beside it resolve by their relative paths.
      expect((await read('skill://weftcut/craft/rules.md')).text!.length).toBeGreaterThan(0)
      expect((await read('skill://weftcut/motif-authoring.md')).text!.length).toBeGreaterThan(0)
      expect((await read('skill://weftcut/templates/three-model.zip')).blob!.length).toBeGreaterThan(0)
      await expect(client.readResource({ uri: 'skill://weftcut/../../package.json' })).rejects.toThrow(/not a file of the weftcut skill/)
      const view = await client.callTool({ name: 'read_project', arguments: { view: 'skill', path: 'craft/rules.md' } }) as { isError?: boolean; content: Array<{ text: string }> }
      expect(view.isError).toBeFalsy()
      expect(view.content[0]!.text).toBe((await read('skill://weftcut/craft/rules.md')).text)
    } finally { await client.close() }
  } finally { await app.close() }
})
