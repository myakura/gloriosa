/**
 * Detects if the system is in dark mode
 * @returns {boolean} True if dark mode is enabled, false otherwise
 */
function isDarkMode() {
	// Note: this works only on non-service-worker contexts since its dependance on `window.matchMedia`. This is intentional as there's not really cross-browser way to detect light/dark mode for icon updates.
	if (typeof window !== 'undefined' && 'matchMedia' in window) {
		return window.matchMedia('(prefers-color-scheme: dark)').matches;
	}
	return false;
}

/**
 * Updates the extension icon based on dark mode and enables/disables the extension based on the number of selected tabs
 * @todo switch to use `icon_variants` once it's widely supported
 */
async function updateIcon() {
	const icon = isDarkMode() ? 'icons/icon_white.png' : 'icons/icon_black.png';
	try {
		await chrome.action.setIcon({ path: icon });
	}
	catch (error) {
		console.log(error);
	}
}

// Track extraction state to prevent multiple simultaneous extractions
let isExtracting = false;

// Listen for browser action clicks
chrome.action.onClicked.addListener(async (tab) => {
	console.log('Browser action clicked for tab:', tab.id, tab.url);
	try {
		await handleBrowserAction(tab);
	}
	catch (error) {
		console.error('Browser action failed:', error);
		showErrorBadge('✗');
	}
});

// Listen for keyboard commands
chrome.commands.onCommand.addListener(async (command, tab) => {
	if (command !== 'get-content-in-markdown') return;

	// Chrome and Firefox 126+ (Bug 1885296) pass the active tab; fall back to
	// tabs.query only when the command fires without a tab context (or on Firefox <126).
	const targetTab = tab?.id != null
		? tab
		: (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
	if (targetTab?.id == null) return;
	try {
		await handleBrowserAction(targetTab);
	}
	catch (error) {
		console.error('Command action failed:', error);
		showErrorBadge('✗');
	}
});

/**
 * Main handler for browser action clicks
 * @param {chrome.tabs.Tab} tab - The active tab
 */
async function handleBrowserAction(tab) {
	// Prevent multiple simultaneous extractions
	if (isExtracting) {
		console.warn('Extraction already in progress, ignoring click');
		return;
	}

	console.log('Starting content extraction for tab:', tab.id);
	isExtracting = true;

	try {
		console.log('Injecting content script...');
		const extractedContent = await injectContentScript(tab.id);

		if (!extractedContent.success) {
			console.error('Content extraction failed:', extractedContent.error);
			throw new Error(extractedContent.error || 'Content extraction failed');
		}

		console.log('Content extracted successfully, title:', extractedContent.title);

		// Ensure we have Markdown from the content script
		if (!extractedContent.markdown) {
			throw new Error('Failed to convert content to Markdown');
		}

		console.log('Markdown conversion complete, length:', extractedContent.markdown.length, 'characters');

		console.log('Copying to clipboard...');
		await copyText(tab.id, extractedContent.markdown);

		showSuccessBadge('✓');

		console.log('Content successfully copied to clipboard');
	}
	catch (error) {
		console.error('Content extraction failed:', error);
		showErrorBadge('✗');

		if (error.message.includes('restricted')) {
			console.error('Error type: Restricted page');
		}
		else if (error.message.includes('No readable content')) {
			console.error('Error type: No readable content');
		}
		else if (error.message.includes('clipboard')) {
			console.error('Error type: Clipboard failure');
		}
		else if (error.message.includes('timeout')) {
			console.error('Error type: Timeout');
		}
		else {
			console.error('Error type: Unknown');
		}
	}
	finally {
		isExtracting = false;
		console.log('Extraction state reset');
	}
}

const OFFSCREEN_DOCUMENT_PATH = 'gloriosa_offscreen.html';
let offscreenCreating = null;

/**
 * Ensures the Chrome offscreen document for clipboard access exists.
 * @returns {Promise<void>}
 */
async function ensureOffscreenDocument() {
	if (!('offscreen' in chrome) || !chrome.offscreen) {
		throw new Error('Offscreen API is unavailable');
	}
	if (typeof chrome.offscreen.hasDocument === 'function' && await chrome.offscreen.hasDocument()) {
		return;
	}
	if (offscreenCreating) {
		await offscreenCreating;
		return;
	}
	offscreenCreating = chrome.offscreen.createDocument({
		url: chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH),
		reasons: ['CLIPBOARD'],
		justification: 'Write extracted Markdown content to the clipboard from the service worker.',
	});
	try {
		await offscreenCreating;
	}
	catch (error) {
		if (typeof chrome.offscreen.hasDocument === 'function' && await chrome.offscreen.hasDocument()) {
			return;
		}
		if (String(error?.message ?? error).includes('Only a single offscreen')) {
			return;
		}
		throw error;
	}
	finally {
		offscreenCreating = null;
	}
}

/**
 * Copies the given text to the clipboard via the Chrome offscreen document.
 * @param {string} text - The text to copy to the clipboard
 * @returns {Promise<void>}
 */
async function copyTextViaOffscreen(text) {
	await ensureOffscreenDocument();
	const response = await chrome.runtime.sendMessage({
		action: 'copy-to-clipboard',
		text,
	});
	if (!response || response.error || !response.data?.copied) {
		throw new Error(response?.error || 'Failed to write to clipboard via offscreen document');
	}
}

/**
 * Copies the given text to the clipboard, using the background context (Firefox),
 * an offscreen document (Chrome), or tab script injection as a fallback
 * so copying works on non-secure http:// pages as well.
 * @param {number} tabId - The tab ID to copy in as fallback
 * @param {string} text - The text to copy to the clipboard
 * @returns {Promise<void>}
 */
async function copyText(tabId, text) {
	if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
		try {
			await navigator.clipboard.writeText(text);
			return;
		}
		catch {
			// Fall through to offscreen or tab script injection.
		}
	}

	let offscreenError = null;
	if ('offscreen' in chrome && chrome.offscreen && typeof chrome.offscreen.createDocument === 'function') {
		try {
			await copyTextViaOffscreen(text);
			return;
		}
		catch (error) {
			offscreenError = error;
		}
	}

	try {
		const results = await chrome.scripting.executeScript({
			target: { tabId },
			func: async (textToCopy) => {
				await navigator.clipboard.writeText(textToCopy);
				return true;
			},
			args: [text],
		});
		const first = results?.[0];
		if (!first || first.error || first.result !== true) {
			throw new Error(first?.error?.message || 'Failed to write to clipboard');
		}
	}
	catch (fallbackError) {
		throw offscreenError || fallbackError;
	}
}

/**
 * Inject content script with Readability.js into the active tab
 * @param {number} tabId - The tab ID to inject into
 * @returns {Promise<Object>} - Extraction result
 */
async function injectContentScript(tabId) {
	let cleanup = () => {};
	try {
		console.log('Setting up message listener for tab:', tabId);

		// Set up message listener BEFORE injecting the script to avoid race condition
		const extractionPromise = new Promise((resolve, reject) => {
			const messageListener = (message, sender) => {
				if (sender.tab?.id === tabId && message.type === 'CONTENT_EXTRACTED') {
					console.log('Received extraction result from content script');
					cleanup();
					resolve({
						success: message.success,
						content: message.content,
						title: message.title,
						markdown: message.markdown,
						error: message.error
					});
				}
			};

			// Set a timeout to handle cases where no response is received
			const timeoutId = setTimeout(() => {
				console.error('Content extraction timed out after 10 seconds');
				cleanup();
				reject(new Error('Content extraction timeout'));
			}, 10000); // 10 second timeout

			cleanup = () => {
				chrome.runtime.onMessage.removeListener(messageListener);
				clearTimeout(timeoutId);
			};

			chrome.runtime.onMessage.addListener(messageListener);
		});

		console.log('Injecting Readability.js library...');
		await chrome.scripting.executeScript({
			target: { tabId },
			files: ['lib/readability-0.6.0.js']
		});
		console.log('Readability.js injected successfully');

		console.log('Injecting Turndown.js library...');
		await chrome.scripting.executeScript({
			target: { tabId },
			files: ['lib/turndown-7.2.1.js']
		});
		console.log('Turndown.js injected successfully');

		console.log('Injecting content script...');
		await chrome.scripting.executeScript({
			target: { tabId },
			files: ['gloriosa_content.js']
		});
		console.log('Content script injected successfully');

		console.log('Waiting for extraction result...');
		return await extractionPromise;

	}
	catch (error) {
		cleanup();
		console.error('Script injection failed:', error);

		if (error.message.includes('Cannot access') || error.message.includes('Cannot access a chrome')) {
			console.error('Attempted to inject into restricted page (chrome://, about:, etc.)');
			throw new Error('Cannot extract content from this page (restricted)');
		}
		else if (error.message.includes('No tab with id')) {
			console.error('Tab not found:', tabId);
			throw new Error('Tab not found');
		}
		else if (error.message.includes('timeout')) {
			throw error; // Re-throw timeout errors as-is
		}
		else {
			throw new Error('Failed to inject content script: ' + error.message);
		}
	}
}

/**
 * Show success indicator on browser action badge
 * @param {string} text - Badge text to display
 */
function showSuccessBadge(text = '✓') {
	chrome.action.setBadgeText({ text });
	chrome.action.setBadgeBackgroundColor({ color: '#34a853' });

	// Clear badge after 2 seconds
	setTimeout(() => {
		chrome.action.setBadgeText({ text: '' });
	}, 2000);
}

/**
 * Show error indicator on browser action badge
 * @param {string} text - Badge text to display
 */
function showErrorBadge(text = '✗') {
	chrome.action.setBadgeText({ text });
	chrome.action.setBadgeBackgroundColor({ color: '#ea4335' });

	// Clear badge after 3 seconds
	setTimeout(() => {
		chrome.action.setBadgeText({ text: '' });
	}, 3000);
}

// Icon updates

chrome.windows.onFocusChanged.addListener(async () => {
	await updateIcon();
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
	console.log('Tab activated:', tabId);
	await updateIcon();
});

chrome.tabs.onHighlighted.addListener(async ({ tabIds }) => {
	console.log('Tab highlighted:', tabIds);
	await updateIcon();
});

/**
 * Initializes the extension
 */
function initialize() {
	// Note: top-level await is not supported in service workers so this has to be a promise chain
	updateIcon().catch((error) => {
		console.log('Error on initialization:', error);
	});
}

initialize();
