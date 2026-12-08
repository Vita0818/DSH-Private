/** Chromium browser tools from the pinned Playwright MCP server. @module */

import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { BrowserMcpConfig, mountSessionMcp, validateBrowserMcpConfig } from '@deepseek-ai/dsh-experimental-browser-use-runtime/mcp'
import type {} from '@deepseek-ai/dsh-working-directory'

/** Cordis identity for the Playwright MCP browser provider. */
export const name = 'experimental-browser-use-playwright-mcp'

/** Services required for scoped MCP startup and prompt readiness checks. */
export const inject = ['browserUse', 'agents', 'tools', 'systemPrompt', 'workingDirectory']

/** Fixed Chromium launch or existing-browser attachment settings. */
export type Config = BrowserMcpConfig

/** Validate the launch or attachment configuration before activation. */
export const Config: typeof BrowserMcpConfig = BrowserMcpConfig

const desktopBrowserTools = [
  'browser_navigate', 'browser_navigate_back', 'browser_snapshot', 'browser_click', 'browser_type',
  'browser_fill_form', 'browser_select_option', 'browser_press_key', 'browser_hover',
  'browser_tabs', 'browser_wait_for', 'browser_take_screenshot', 'browser_close',
]

// Exact matches against the pinned server let new upstream wording pass through unchanged.
const desktopBrowserDescriptions = {
  'Capture accessibility snapshot of the current page, this is better than screenshot':
    'Get the accessibility tree and element refs for actions. Refresh after page changes.',
  "Take a screenshot of the current page. You can't perform actions based on the screenshot, use browser_snapshot for actions.":
    'Capture page pixels. Use browser_snapshot to locate elements for actions.',
  'Go back to the previous page in the history': 'Go back in page history.',
  'Human-readable element description used to obtain permission to interact with the element': 'Element description for permission.',
  'Exact target element reference from the page snapshot, or a unique element selector': 'Exact snapshot ref or unique selector.',
  'Whether to perform a double click instead of a single click': 'Double-click instead of single-click.',
  'Button to click, defaults to left': 'Mouse button. Defaults to left.',
  'Modifier keys to press': 'Modifier keys.',
  'Value to fill in the field. If the field is a checkbox, the value should be `true` or `false`. If the field is a combobox, the value should be the text of the option.':
    'Checkboxes use "true" or "false". Comboboxes use option text.',
  'Name of the key to press or a character to generate, such as `ArrowLeft` or `a`': 'Key name or character, e.g. ArrowLeft or a.',
  'Array of values to select in the dropdown. This can be a single value or multiple values.': 'One or more dropdown values.',
  'Save snapshot to markdown file instead of returning it in the response.': 'Save Markdown to a file instead of returning it.',
  'Limit the depth of the snapshot tree': 'Maximum snapshot tree depth.',
  "Include each element's bounding box as [box=x,y,width,height] in the snapshot. Coordinates are viewport-relative, in CSS pixels (Element.getBoundingClientRect)":
    'Add viewport-relative [box=x,y,width,height] in CSS pixels.',
  'Tab index, used for close/select. If omitted for close, current tab is closed.': 'Tab index to close or select. Omit to close the current tab.',
  'URL to navigate to in the new tab, used for new.': 'URL for a new tab.',
  'Image format for the screenshot. If unset, inferred from the filename extension, otherwise png.': 'Image format. Defaults to filename extension, then PNG.',
  'File name to save the screenshot to. Defaults to `page-{timestamp}.{png|jpeg|webp}` if not specified. Prefer relative file names to stay within the output directory.':
    'Prefer a relative path within the output directory. Default is page-{timestamp}.{png|jpeg|webp}.',
  'When true, takes a screenshot of the full scrollable page, instead of the currently visible viewport. Cannot be used with element screenshots.':
    'Full scrollable page. Defaults to viewport. Incompatible with an element target.',
  'Image resolution scale. "css" produces a screenshot sized in CSS pixels (smaller, consistent across devices). "device" produces a high-resolution screenshot using device pixels (larger, accounts for the device pixel ratio). Default is css.':
    '"css" for CSS pixels (default), "device" for device pixels.',
  'Whether to submit entered text (press Enter after)': 'Press Enter after typing.',
  'Whether to type one character at a time. Useful for triggering key handlers in the page. By default entire text is filled in at once.':
    'Type one character at a time for key handlers. Default fills all text at once.',
  'Wait for text to appear or disappear or a specified time to pass': 'Wait for text to appear or disappear, or for a duration.',
  'The time to wait in seconds': 'Seconds to wait.',
  'The text to wait for': 'Text to appear.',
  'The text to wait for to disappear': 'Text to disappear.',
}

/**
 * Expose Playwright's upstream tools in each live Session's scope.
 * The pinned npm server runs under the current Node executable; browser state is not persisted by DSH.
 * @param ctx - provider context supplying browser use, Agents, and tools.
 * @param config - validated browser choice and optional tool timeout.
 */
export function apply(ctx: Context, config: Config): void {
  validateBrowserMcpConfig(config)
  const cli = join(dirname(fileURLToPath(import.meta.resolve('@playwright/mcp/package.json'))), 'cli.js')
  // Upstream environment options can otherwise replace the configured browser
  // mode or import an unrelated profile. Empty values mean absent to its parser.
  const env = Object.fromEntries(Object.keys(process.env)
    .filter(key => key.toUpperCase().startsWith('PLAYWRIGHT_MCP_'))
    .map(key => [key, '']))
  const args = [cli, '--browser', 'chromium']
  const privateRoot = config.mode === 'launch' ? process.env.DSH_DESKTOP_PRIVATE_ROOT : undefined
  if (config.mode === 'attach') {
    args.push('--cdp-endpoint', config.endpoint)
  } else {
    args.push('--isolated')
    if (config.headless) args.push('--headless')
    if (config.executablePath !== undefined) args.push('--executable-path', config.executablePath)
  }
  if (privateRoot !== undefined) {
    const outputDirectory = join(privateRoot, 'browser')
    mkdirSync(outputDirectory, { recursive: true, mode: 0o700 })
    args.push('--output-dir', outputDirectory)
    const temp = join(privateRoot, 'tmp')
    Object.assign(env, { ELECTRON_RUN_AS_NODE: '1', TMPDIR: temp, TMP: temp, TEMP: temp })
  }
  mountSessionMcp(ctx, {
    name: 'playwright-mcp',
    exclusive: config.mode === 'attach',
    command: process.execPath,
    args,
    env,
    ...privateRoot === undefined ? {} : {
      startOnDemand: true, allowedTools: desktopBrowserTools, modelDescriptionReplacements: desktopBrowserDescriptions,
    },
    ...config.toolCallTimeoutMs === undefined ? {} : { toolCallTimeoutMs: config.toolCallTimeoutMs },
  })
}
