'use strict';

/**
 * @file offscreen document script for copying text to the clipboard in Chrome
 */

/**
 * Copies text using a textarea and `document.execCommand('copy')`.
 * Chrome offscreen documents are never focused, so `navigator.clipboard.writeText()`
 * rejects with `NotAllowedError`, whereas `execCommand('copy')` succeeds with the
 * `clipboardWrite` permission (Chromium Issue 40738001).
 * @param {string} text
 */
function copyViaExecCommand(text) {
	const textarea = document.getElementById('clipboard-buffer');
	if (!(textarea instanceof HTMLTextAreaElement)) {
		throw new Error('Clipboard buffer element not found');
	}
	textarea.value = text;
	textarea.select();
	let copied = false;
	try {
		copied = document.execCommand('copy');
	}
	finally {
		textarea.value = '';
	}
	if (!copied) {
		throw new Error('document.execCommand("copy") returned false');
	}
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
	if (message?.action !== 'copy-to-clipboard') {
		return false;
	}

	try {
		if (typeof message.text !== 'string') {
			throw new Error('Clipboard text must be a string');
		}
		copyViaExecCommand(message.text);
		sendResponse({ data: { copied: true } });
	}
	catch (error) {
		sendResponse({ error: String(error?.message ?? error) });
	}
	return false;
});
