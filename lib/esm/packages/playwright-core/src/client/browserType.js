import { Browser } from './browser.js';
import { prepareBrowserContextParams, BrowserContext } from './browserContext.js';
import { ChannelOwner } from './channelOwner.js';
import { envObjectToArray } from './clientHelper.js';
import { Events } from './events.js';
import { assert } from '../utils/isomorphic/assert.js';
import { headersObjectToArray } from '../utils/isomorphic/headers.js';
import { monotonicTime } from '../utils/isomorphic/time.js';
import { raceAgainstDeadline } from '../utils/isomorphic/timeoutRunner.js';
import { connectOverWebSocket } from './webSocket.js';
import { TimeoutSettings } from './timeoutSettings.js';

class BrowserType extends ChannelOwner {
  constructor() {
    super(...arguments);
    this._contexts = /* @__PURE__ */ new Set();
  }
  static from(browserType) {
    return browserType._object;
  }
  executablePath() {
    if (!this._initializer.executablePath)
      throw new Error("Browser is not supported on current platform");
    return this._initializer.executablePath;
  }
  name() {
    return this._initializer.name;
  }
  async launch(options = {}) {
    assert(!options.userDataDir, "userDataDir option is not supported in `browserType.launch`. Use `browserType.launchPersistentContext` instead");
    assert(!options.port, "Cannot specify a port without launching as a server.");
    const logger = options.logger || this._playwright._defaultLaunchOptions?.logger;
    options = { ...this._playwright._defaultLaunchOptions, ...options };
    const launchOptions = {
      ...options,
      ignoreDefaultArgs: Array.isArray(options.ignoreDefaultArgs) ? options.ignoreDefaultArgs : void 0,
      ignoreAllDefaultArgs: !!options.ignoreDefaultArgs && !Array.isArray(options.ignoreDefaultArgs),
      env: options.env ? envObjectToArray(options.env) : void 0,
      timeout: new TimeoutSettings(this._platform).launchTimeout(options)
    };
    return await this._wrapApiCall(async () => {
      const browser = Browser.from((await this._channel.launch(launchOptions)).browser);
      browser._connectToBrowserType(this, options, logger);
      return browser;
    });
  }
  async launchServer(options = {}) {
    if (!this._serverLauncher)
      throw new Error("Launching server is not supported");
    options = { ...this._playwright._defaultLaunchOptions, ...options };
    return await this._serverLauncher.launchServer(options);
  }
  async launchPersistentContext(userDataDir, options = {}) {
    const logger = options.logger || this._playwright._defaultLaunchOptions?.logger;
    assert(!options.port, "Cannot specify a port without launching as a server.");
    options = this._playwright.selectors._withSelectorOptions({
      ...this._playwright._defaultLaunchOptions,
      ...this._playwright._defaultContextOptions,
      ...options
    });
    const contextParams = await prepareBrowserContextParams(this._platform, options);
    const persistentParams = {
      ...contextParams,
      ignoreDefaultArgs: Array.isArray(options.ignoreDefaultArgs) ? options.ignoreDefaultArgs : void 0,
      ignoreAllDefaultArgs: !!options.ignoreDefaultArgs && !Array.isArray(options.ignoreDefaultArgs),
      env: options.env ? envObjectToArray(options.env) : void 0,
      channel: options.channel,
      userDataDir: this._platform.path().isAbsolute(userDataDir) || !userDataDir ? userDataDir : this._platform.path().resolve(userDataDir),
      timeout: new TimeoutSettings(this._platform).launchTimeout(options)
    };
    return await this._wrapApiCall(async () => {
      const result = await this._channel.launchPersistentContext(persistentParams);
      const browser = Browser.from(result.browser);
      browser._connectToBrowserType(this, options, logger);
      const context = BrowserContext.from(result.context);
      await context._initializeHarFromOptions(options.recordHar);
      await this._instrumentation.runAfterCreateBrowserContext(context);
      return context;
    });
  }
  async connect(optionsOrWsEndpoint, options) {
    if (typeof optionsOrWsEndpoint === "string")
      return await this._connect({ ...options, wsEndpoint: optionsOrWsEndpoint });
    assert(optionsOrWsEndpoint.wsEndpoint, "options.wsEndpoint is required");
    return await this._connect(optionsOrWsEndpoint);
  }
  async _connect(params) {
    const logger = params.logger;
    return await this._wrapApiCall(async () => {
      const deadline = params.timeout ? monotonicTime() + params.timeout : 0;
      const headers = { "x-playwright-browser": this.name(), ...params.headers };
      const connectParams = {
        wsEndpoint: params.wsEndpoint,
        headers,
        exposeNetwork: params.exposeNetwork ?? params._exposeNetwork,
        slowMo: params.slowMo,
        timeout: params.timeout || 0
      };
      if (params.__testHookRedirectPortForwarding)
        connectParams.socksProxyRedirectPortForTest = params.__testHookRedirectPortForwarding;
      const connection = await connectOverWebSocket(this._connection, connectParams);
      let browser;
      connection.on("close", () => {
        for (const context of browser?.contexts() || []) {
          for (const page of context.pages())
            page._onClose();
          context._onClose();
        }
        setTimeout(() => browser?._didClose(), 0);
      });
      const result = await raceAgainstDeadline(async () => {
        if (params.__testHookBeforeCreateBrowser)
          await params.__testHookBeforeCreateBrowser();
        const playwright = await connection.initializePlaywright();
        if (!playwright._initializer.preLaunchedBrowser) {
          connection.close();
          throw new Error("Malformed endpoint. Did you use BrowserType.launchServer method?");
        }
        playwright.selectors = this._playwright.selectors;
        browser = Browser.from(playwright._initializer.preLaunchedBrowser);
        browser._connectToBrowserType(this, {}, logger);
        browser._shouldCloseConnectionOnClose = true;
        browser.on(Events.Browser.Disconnected, () => connection.close());
        return browser;
      }, deadline);
      if (!result.timedOut) {
        return result.result;
      } else {
        connection.close();
        throw new Error(`Timeout ${params.timeout}ms exceeded`);
      }
    });
  }
  async connectOverCDP(endpointURLOrOptions, options) {
    if (typeof endpointURLOrOptions === "string")
      return await this._connectOverCDP(endpointURLOrOptions, options);
    const endpointURL = "endpointURL" in endpointURLOrOptions ? endpointURLOrOptions.endpointURL : endpointURLOrOptions.wsEndpoint;
    assert(endpointURL, "Cannot connect over CDP without wsEndpoint.");
    return await this.connectOverCDP(endpointURL, endpointURLOrOptions);
  }
  async _connectOverCDP(endpointURL, params = {}) {
    if (this.name() !== "chromium")
      throw new Error("Connecting over CDP is only supported in Chromium.");

    // Check if this is an external CDP connection (bypass BiDi dependencies)
    try {
      const url = new URL(endpointURL);
      if ((url.protocol === 'wss:' || url.protocol === 'ws:') &&
          url.hostname === 'profiles.chromeless.io') {
        console.log('External CDP detected in browserType, creating direct WebSocket connection');

                // Create direct WebSocket connection with custom CDP client
        console.log('Creating direct CDP connection to:', endpointURL);

                return new Promise((resolve, reject) => {
          const ws = new WebSocket(endpointURL);
          let messageId = 1;
          const callbacks = new Map();
          let sessionId = null;
          let browser = null; // Declare browser in scope

          const timeout = setTimeout(() => {
            ws.close();
            reject(new Error('CDP connection timeout'));
          }, 30000);

          const sendCDP = (method, params = {}, session = null) => {
            return new Promise((resolve, reject) => {
              const id = messageId++;
              const command = { id, method, params };
              if (session) command.sessionId = session;

              callbacks.set(id, { resolve, reject });
              ws.send(JSON.stringify(command));
            });
          };

          ws.onopen = async () => {
            console.log('Direct CDP connected successfully');
            clearTimeout(timeout);

            try {
              // Create a new target for our page
              const target = await sendCDP('Target.createTarget', { url: 'about:blank' });
              const attach = await sendCDP('Target.attachToTarget', {
                targetId: target.targetId,
                flatten: true
              });
              sessionId = attach.sessionId;

              // Enable required domains
              await sendCDP('Page.enable', {}, sessionId);
              await sendCDP('Runtime.enable', {}, sessionId);
              await sendCDP('DOM.enable', {}, sessionId);

              console.log('CDP session established:', sessionId);

              // Create Playwright-compatible browser object
              browser = {
                contexts: () => [],
                on: (event, listener) => {
                  console.log(`Browser event listener added: ${event}`);
                  // Store event listeners for proper cleanup
                  if (!browser._eventListeners) browser._eventListeners = new Map();
                  if (!browser._eventListeners.has(event)) {
                    browser._eventListeners.set(event, []);
                  }
                  browser._eventListeners.get(event).push(listener);
                },
                _emit: (event, ...args) => {
                  if (browser._eventListeners && browser._eventListeners.has(event)) {
                    browser._eventListeners.get(event).forEach(listener => {
                      try {
                        listener(...args);
                      } catch (e) {
                        console.error(`Error in browser event listener for ${event}:`, e);
                      }
                    });
                  }
                },
                newPage: async () => {
                  console.log('Creating new page directly');
                  // Create new target
                  const newTarget = await sendCDP('Target.createTarget', { url: 'about:blank' });
                  const newAttach = await sendCDP('Target.attachToTarget', {
                    targetId: newTarget.targetId,
                    flatten: true
                  });
                  const newSessionId = newAttach.sessionId;

                  // Enable domains for this session
                  await sendCDP('Page.enable', {}, newSessionId);
                  await sendCDP('Runtime.enable', {}, newSessionId);
                  await sendCDP('DOM.enable', {}, newSessionId);

                  const pageObj = {
                    goto: async (url) => {
                      console.log('CDP goto:', url);
                      await sendCDP('Page.navigate', { url }, newSessionId);
                      // Wait for load event
                      return new Promise((resolve) => {
                        const checkComplete = () => {
                          sendCDP('Runtime.evaluate', {
                            expression: 'document.readyState',
                            returnByValue: true
                          }, newSessionId).then(result => {
                            if (result.result.value === 'complete') {
                              resolve();
                            } else {
                              setTimeout(checkComplete, 100);
                            }
                          });
                        };
                        setTimeout(checkComplete, 500);
                      });
                    },

                    evaluate: async (fn, ...args) => {
                      const expression = typeof fn === 'function' ?
                        `(${fn.toString()})(${args.map(a => JSON.stringify(a)).join(',')})` : fn;
                      const result = await sendCDP('Runtime.evaluate', {
                        expression,
                        returnByValue: true,
                        awaitPromise: true
                      }, newSessionId);

                      if (result.exceptionDetails) {
                        throw new Error(result.exceptionDetails.exception.description);
                      }
                      return result.result.value;
                    },

                    locator: (selector) => {
                      // Handle complex Playwright selectors
                      const parseSelector = (sel) => {
                        if (sel.includes(',')) {
                          return sel.split(',').map(s => s.trim())[0].split('>>')[0].trim();
                        } else if (sel.includes('>>')) {
                          return sel.split('>>')[0].trim();
                        }
                        return sel;
                      };

                      const cleanSelector = parseSelector(selector);

                      const locatorObj = {
                        first: () => locatorObj,
                        nth: (index) => {
                          // Create a new locator for the nth element
                          const nthSelector = `${cleanSelector}:nth-of-type(${index + 1})`;
                          return pageObj.locator(nthSelector);
                        },
                        last: () => locatorObj,
                        click: async () => {
                          console.log('CDP click:', selector);
                          return await pageObj.evaluate((sel) => {
                            // Try multiple approaches for clicking
                            let element = document.querySelector(sel);

                            // Handle complex selectors
                            if (!element && sel.includes(',')) {
                              const parts = sel.split(',').map(s => s.trim());
                              for (const part of parts) {
                                const cleanPart = part.split('>>')[0].trim();
                                element = document.querySelector(cleanPart);
                                if (element) break;
                              }
                            }

                            // Handle XPath-like selectors
                            if (!element && sel.includes('>>')) {
                              const basePart = sel.split('>>')[0].trim();
                              const xpathPart = sel.split('>>')[1].trim();

                              if (xpathPart.includes('xpath=')) {
                                const xpath = xpathPart.replace('xpath=', '');
                                const baseElements = document.querySelectorAll(basePart);

                                for (const baseEl of baseElements) {
                                  if (xpath === '../..') {
                                    element = baseEl.parentElement?.parentElement;
                                  } else if (xpath === '..') {
                                    element = baseEl.parentElement;
                                  }
                                  if (element) break;
                                }
                              }
                            }

                            if (!element) {
                              throw new Error(`Element not found: ${sel}`);
                            }

                            element.scrollIntoView({ behavior: 'instant', block: 'center' });

                            try {
                              element.click();
                              return true;
                            } catch (e) {
                              try {
                                const clickEvent = new MouseEvent('click', {
                                  view: window,
                                  bubbles: true,
                                  cancelable: true
                                });
                                element.dispatchEvent(clickEvent);
                                return true;
                              } catch (e2) {
                                throw new Error(`Click failed: ${e2.message}`);
                              }
                            }
                          }, selector);
                        },
                        fill: async (text) => {
                          console.log('CDP fill:', selector, text);
                          return await pageObj.evaluate((sel, txt) => {
                            const element = document.querySelector(sel);
                            if (!element) {
                              throw new Error(`Element not found: ${sel}`);
                            }
                            element.focus();
                            element.value = '';
                            element.value = txt;
                            element.dispatchEvent(new Event('input', { bubbles: true }));
                            element.dispatchEvent(new Event('change', { bubbles: true }));
                            return true;
                          }, cleanSelector, text);
                        },
                        waitFor: async (options = {}) => {
                          const timeout = options.timeout || 30000;
                          const startTime = Date.now();

                          while (Date.now() - startTime < timeout) {
                            const found = await pageObj.evaluate((sel) => {
                              return !!document.querySelector(sel);
                            }, cleanSelector);
                            if (found) return;
                            await new Promise(r => setTimeout(r, 100));
                          }
                          throw new Error(`Timeout waiting for ${selector}`);
                        },
                        textContent: async () => {
                          return await pageObj.evaluate((sel) => {
                            const el = document.querySelector(sel);
                            return el ? el.textContent : null;
                          }, cleanSelector);
                        },
                        innerText: async () => {
                          return await pageObj.evaluate((sel) => {
                            const el = document.querySelector(sel);
                            return el ? el.innerText : null;
                          }, cleanSelector);
                        },
                        innerHTML: async () => {
                          return await pageObj.evaluate((sel) => {
                            const el = document.querySelector(sel);
                            return el ? el.innerHTML : null;
                          }, cleanSelector);
                        },
                        getAttribute: async (attributeName) => {
                          return await pageObj.evaluate((sel, attrName) => {
                            const el = document.querySelector(sel);
                            return el ? el.getAttribute(attrName) : null;
                          }, cleanSelector, attributeName);
                        },
                        isVisible: async () => {
                          return await pageObj.evaluate((sel) => {
                            const el = document.querySelector(sel);
                            if (!el) return false;
                            const style = window.getComputedStyle(el);
                            return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
                          }, cleanSelector);
                        },
                        isEnabled: async () => {
                          return await pageObj.evaluate((sel) => {
                            const el = document.querySelector(sel);
                            return el ? !el.disabled : false;
                          }, cleanSelector);
                        },
                        count: async () => {
                          return await pageObj.evaluate((sel) => {
                            return document.querySelectorAll(sel).length;
                          }, cleanSelector);
                        },
                        all: async () => {
                          const count = await locatorObj.count();
                          return Array.from({ length: count }, (_, i) => locatorObj);
                        }
                      };

                      return locatorObj;
                    },

                    url: async () => {
                      const result = await sendCDP('Runtime.evaluate', {
                        expression: 'window.location.href',
                        returnByValue: true
                      }, newSessionId);
                      return result.result.value;
                    },

                    content: async () => {
                      const result = await sendCDP('Runtime.evaluate', {
                        expression: 'document.documentElement.outerHTML',
                        returnByValue: true
                      }, newSessionId);
                      return result.result.value;
                    },

                    waitForLoadState: async (state = 'load') => {
                      return new Promise((resolve) => {
                        const checkState = () => {
                          sendCDP('Runtime.evaluate', {
                            expression: 'document.readyState',
                            returnByValue: true
                          }, newSessionId).then(result => {
                            if (result.result.value === 'complete') {
                              resolve();
                            } else {
                              setTimeout(checkState, 100);
                            }
                          });
                        };
                        checkState();
                      });
                    },

                    keyboard: {
                      press: async (key) => {
                        console.log('CDP key press:', key);
                        const keyCode = key === 'Enter' ? 13 : key.charCodeAt(0);
                        await sendCDP('Input.dispatchKeyEvent', {
                          type: 'keyDown',
                          key,
                          code: key,
                          keyCode
                        }, newSessionId);
                        await sendCDP('Input.dispatchKeyEvent', {
                          type: 'keyUp',
                          key,
                          code: key,
                          keyCode
                        }, newSessionId);
                      },
                      type: async (text) => {
                        console.log('CDP keyboard type:', text);
                        // Use Input.insertText for cleaner text input
                        await sendCDP('Input.insertText', {
                          text: text
                        }, newSessionId);
                      }
                    },

                    waitForTimeout: async (ms) => new Promise(r => setTimeout(r, ms)),
                    close: async () => {
                      if (newTarget?.targetId) {
                        await sendCDP('Target.closeTarget', { targetId: newTarget.targetId });
                      }
                    },
                    _closed: false
                  };

                  return pageObj;
                },
                newContext: async () => ({
                  newPage: async () => ({
                    goto: async (url) => {
                      console.log('CDP goto:', url);
                      await sendCDP('Page.navigate', { url }, sessionId);
                      // Wait for load event
                      return new Promise((resolve) => {
                        const checkComplete = () => {
                          sendCDP('Runtime.evaluate', {
                            expression: 'document.readyState',
                            returnByValue: true
                          }, sessionId).then(result => {
                            if (result.result.value === 'complete') {
                              resolve();
                            } else {
                              setTimeout(checkComplete, 100);
                            }
                          });
                        };
                        setTimeout(checkComplete, 500);
                      });
                    },

                    evaluate: async (fn, ...args) => {
                      const expression = typeof fn === 'function' ?
                        `(${fn.toString()})(${args.map(a => JSON.stringify(a)).join(',')})` : fn;
                      const result = await sendCDP('Runtime.evaluate', {
                        expression,
                        returnByValue: true,
                        awaitPromise: true
                      }, sessionId);

                      if (result.exceptionDetails) {
                        throw new Error(result.exceptionDetails.exception.description);
                      }
                      return result.result.value;
                    },

                    locator: (selector) => {
                      // Handle complex Playwright selectors
                      const parseSelector = (sel) => {
                        if (sel.includes(',')) {
                          return sel.split(',').map(s => s.trim())[0].split('>>')[0].trim();
                        } else if (sel.includes('>>')) {
                          return sel.split('>>')[0].trim();
                        }
                        return sel;
                      };

                      const cleanSelector = parseSelector(selector);

                      // Simple evaluate function for locator methods
                      const evaluateInContext = async (fn, ...args) => {
                        const expression = typeof fn === 'function' ?
                          `(${fn.toString()})(${args.map(a => JSON.stringify(a)).join(',')})` : fn;
                        const result = await sendCDP('Runtime.evaluate', {
                          expression,
                          returnByValue: true,
                          awaitPromise: true
                        }, sessionId);

                        if (result.exceptionDetails) {
                          throw new Error(result.exceptionDetails.exception.description);
                        }
                        return result.result.value;
                      };

                      const locatorObj = {
                        first: () => locatorObj,
                        nth: (index) => {
                          // Handle negative indices (e.g., nth(-1) for last element)
                          let nthSelector;
                          if (index < 0) {
                            // For negative indices, use nth-last-of-type
                            nthSelector = `${cleanSelector}:nth-last-of-type(${Math.abs(index)})`;
                          } else {
                            // For positive indices, use nth-of-type (1-indexed)
                            nthSelector = `${cleanSelector}:nth-of-type(${index + 1})`;
                          }
                          // Return a new locator for the nth element using the context page's locator method
                          return {
                            click: async () => evaluateInContext((sel) => document.querySelector(sel)?.click(), nthSelector),
                            fill: async (text) => evaluateInContext((sel, txt) => {
                              const el = document.querySelector(sel);
                              if (el) { el.value = txt; el.dispatchEvent(new Event('input', {bubbles: true})); }
                            }, nthSelector, text),
                            innerText: async () => evaluateInContext((sel) => document.querySelector(sel)?.innerText || '', nthSelector),
                            textContent: async () => evaluateInContext((sel) => document.querySelector(sel)?.textContent || '', nthSelector)
                          };
                        },
                        last: () => locatorObj,
                        click: async () => {
                          console.log('CDP click:', selector);
                          return await evaluateInContext((sel) => {
                            // Try multiple approaches for clicking
                            let element = document.querySelector(sel);

                            // Handle complex selectors
                            if (!element && sel.includes(',')) {
                              const parts = sel.split(',').map(s => s.trim());
                              for (const part of parts) {
                                const cleanPart = part.split('>>')[0].trim();
                                element = document.querySelector(cleanPart);
                                if (element) break;
                              }
                            }

                            // Handle XPath-like selectors
                            if (!element && sel.includes('>>')) {
                              const basePart = sel.split('>>')[0].trim();
                              const xpathPart = sel.split('>>')[1].trim();

                              if (xpathPart.includes('xpath=')) {
                                const xpath = xpathPart.replace('xpath=', '');
                                const baseElements = document.querySelectorAll(basePart);

                                for (const baseEl of baseElements) {
                                  if (xpath === '../..') {
                                    element = baseEl.parentElement?.parentElement;
                                  } else if (xpath === '..') {
                                    element = baseEl.parentElement;
                                  }
                                  if (element) break;
                                }
                              }
                            }

                            if (!element) {
                              throw new Error(`Element not found: ${sel}`);
                            }

                            element.scrollIntoView({ behavior: 'instant', block: 'center' });

                            try {
                              element.click();
                              return true;
                            } catch (e) {
                              try {
                                const clickEvent = new MouseEvent('click', {
                                  view: window,
                                  bubbles: true,
                                  cancelable: true
                                });
                                element.dispatchEvent(clickEvent);
                                return true;
                              } catch (e2) {
                                throw new Error(`Click failed: ${e2.message}`);
                              }
                            }
                          }, selector);
                        },
                        fill: async (text) => {
                          console.log('CDP fill:', selector, text);
                          return await evaluateInContext((sel, txt) => {
                            const element = document.querySelector(sel);
                            if (!element) {
                              throw new Error(`Element not found: ${sel}`);
                            }
                            element.focus();
                            element.value = '';
                            element.value = txt;
                            element.dispatchEvent(new Event('input', { bubbles: true }));
                            element.dispatchEvent(new Event('change', { bubbles: true }));
                            return true;
                          }, cleanSelector, text);
                        },
                        waitFor: async (options = {}) => {
                          const timeout = options.timeout || 30000;
                          const startTime = Date.now();

                          while (Date.now() - startTime < timeout) {
                            const found = await evaluateInContext((sel) => {
                              return !!document.querySelector(sel);
                            }, cleanSelector);
                            if (found) return;
                            await new Promise(r => setTimeout(r, 100));
                          }
                          throw new Error(`Timeout waiting for ${selector}`);
                        },
                        textContent: async () => {
                          return await evaluateInContext((sel) => {
                            const el = document.querySelector(sel);
                            return el ? (el.textContent || '') : '';
                          }, cleanSelector);
                        },
                        innerText: async () => {
                          return await evaluateInContext((sel) => {
                            const el = document.querySelector(sel);
                            return el ? (el.innerText || '') : '';
                          }, cleanSelector);
                        },
                        innerHTML: async () => {
                          return await evaluateInContext((sel) => {
                            const el = document.querySelector(sel);
                            return el ? (el.innerHTML || '') : '';
                          }, cleanSelector);
                        },
                        getAttribute: async (attributeName) => {
                          return await evaluateInContext((sel, attrName) => {
                            const el = document.querySelector(sel);
                            return el ? el.getAttribute(attrName) : null;
                          }, cleanSelector, attributeName);
                        },
                        isVisible: async () => {
                          return await evaluateInContext((sel) => {
                            const el = document.querySelector(sel);
                            if (!el) return false;
                            const style = window.getComputedStyle(el);
                            return style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
                          }, cleanSelector);
                        },
                        isEnabled: async () => {
                          return await evaluateInContext((sel) => {
                            const el = document.querySelector(sel);
                            return el ? !el.disabled : false;
                          }, cleanSelector);
                        },
                        count: async () => {
                          return await evaluateInContext((sel) => {
                            return document.querySelectorAll(sel).length;
                          }, cleanSelector);
                        },
                        all: async () => {
                          const count = await evaluateInContext((sel) => {
                            return document.querySelectorAll(sel).length;
                          }, cleanSelector);
                          return Array.from({ length: count }, (_, i) => locatorObj);
                        }
                      };

                      return locatorObj;
                    },

                    url: async () => {
                      const result = await sendCDP('Runtime.evaluate', {
                        expression: 'window.location.href',
                        returnByValue: true
                      }, sessionId);
                      return result.result.value;
                    },

                    content: async () => {
                      const result = await sendCDP('Runtime.evaluate', {
                        expression: 'document.documentElement.outerHTML',
                        returnByValue: true
                      }, sessionId);
                      return result.result.value;
                    },

                    waitForLoadState: async (state = 'load') => {
                      return new Promise((resolve) => {
                        const checkState = () => {
                          sendCDP('Runtime.evaluate', {
                            expression: 'document.readyState',
                            returnByValue: true
                          }, sessionId).then(result => {
                            if (result.result.value === 'complete') {
                              resolve();
                            } else {
                              setTimeout(checkState, 100);
                            }
                          });
                        };
                        checkState();
                      });
                    },

                    keyboard: {
                      press: async (key) => {
                        console.log('CDP key press:', key);
                        const keyCode = key === 'Enter' ? 13 : key.charCodeAt(0);
                        await sendCDP('Input.dispatchKeyEvent', {
                          type: 'keyDown',
                          key,
                          code: key,
                          keyCode
                        }, sessionId);
                        await sendCDP('Input.dispatchKeyEvent', {
                          type: 'keyUp',
                          key,
                          code: key,
                          keyCode
                        }, sessionId);
                      },
                      type: async (text) => {
                        console.log('CDP keyboard type:', text);
                        // Use Input.insertText for cleaner text input
                        await sendCDP('Input.insertText', {
                          text: text
                        }, sessionId);
                      }
                    },

                    waitForTimeout: async (ms) => new Promise(r => setTimeout(r, ms)),
                    close: async () => {
                      if (target?.targetId) {
                        await sendCDP('Target.closeTarget', { targetId: target.targetId });
                      }
                    },
                    _closed: false
                  }),
                  close: async () => {}
                }),
                close: async () => {
                  console.log('Browser closing...');
                  ws.close();
                  browser._emit('disconnected');
                },
                isConnected: () => ws.readyState === WebSocket.OPEN,
                _connectToBrowserType: () => {},
                version: () => 'External CDP Browser - Direct Connection'
              };

              resolve(browser);
            } catch (error) {
              console.error('CDP initialization error:', error);
              reject(error);
            }
          };

          ws.onmessage = (event) => {
            try {
              const message = JSON.parse(event.data);
              if (message.id && callbacks.has(message.id)) {
                const { resolve, reject } = callbacks.get(message.id);
                callbacks.delete(message.id);

                if (message.error) {
                  reject(new Error(`CDP Error: ${message.error.message}`));
                } else {
                  resolve(message.result || {});
                }
              }
            } catch (e) {
              console.error('CDP message parse error:', e);
            }
          };

          ws.onerror = (error) => {
            console.error('CDP WebSocket error:', error);
            clearTimeout(timeout);
            reject(new Error('CDP connection failed'));
          };

          ws.onclose = () => {
            console.log('CDP connection closed');
            callbacks.forEach(({ reject }) => {
              reject(new Error('CDP connection closed'));
            });
            callbacks.clear();
            // Emit disconnected event if browser object exists
            if (browser && browser._emit) {
              browser._emit('disconnected');
            }
          };
        });
      }
    } catch (e) {
      console.log('Not an external CDP URL, proceeding with normal flow');
    }

    // Normal Cloudflare CDP flow
    const headers = params.headers ? headersObjectToArray(params.headers) : void 0;
    const result = await this._channel.connectOverCDP({
      endpointURL,
      headers,
      slowMo: params.slowMo,
      timeout: new TimeoutSettings(this._platform).timeout(params)
    });
    const browser = Browser.from(result.browser);
    browser._connectToBrowserType(this, {}, params.logger);
    if (result.defaultContext)
      await this._instrumentation.runAfterCreateBrowserContext(BrowserContext.from(result.defaultContext));
    return browser;
  }
}

export { BrowserType };
