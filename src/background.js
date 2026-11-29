/**
 * Background Service Worker (Manifest V3)
 * Manages side panel behavior, context menus, secure messaging, and anti-phishing autofill validation.
 */

import { getRegistrableDomain } from './core/psl.js';
import { isLocalOrPrivateHost } from './core/domain.js';

// Secure storage.session: restrict access to trusted extension contexts only
if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session && chrome.storage.session.setAccessLevel) {
  chrome.storage.session.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {});
}

// Clear in-memory session key when OS locks
if (typeof chrome !== 'undefined' && chrome.idle && chrome.idle.onStateChanged) {
  chrome.idle.onStateChanged.addListener(state => {
    if (state === 'locked' && chrome.storage && chrome.storage.session) {
      chrome.storage.session.remove('sp_active_session').catch(() => {});
    }
  });
}

// Enable side panel to open on toolbar icon click
chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel && chrome.sidePanel.setPanelBehavior) {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(err => {
      console.warn('Could not set side panel behavior:', err);
    });
  }

  // Create context menus for quick actions
  if (chrome.contextMenus) {
    chrome.contextMenus.create({
      id: 'sp-open-panel',
      title: 'Open SimplePass Panel',
      contexts: ['all']
    });
  }
});

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'sp-open-panel' && tab?.windowId) {
      if (chrome.sidePanel && chrome.sidePanel.open) {
        chrome.sidePanel.open({ windowId: tab.windowId });
      }
    }
  });
}

// Handle runtime messages with sender and origin verification
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Verify sender is our own extension
  if (sender.id !== chrome.runtime.id) {
    sendResponse({ success: false, reason: 'unauthorized_sender' });
    return false;
  }

  if (message.type === 'GET_ACTIVE_TAB_INFO') {
    chrome.tabs.query({ active: true, currentWindow: true }, tabs => {
      if (chrome.runtime.lastError || !tabs || tabs.length === 0) {
        sendResponse(null);
        return;
      }
      const activeTab = tabs[0];
      if (activeTab && activeTab.url) {
        try {
          const urlObj = new URL(activeTab.url);
          const hostname = urlObj.hostname.toLowerCase();
          const registrable = getRegistrableDomain(hostname);
          sendResponse({
            tabId: activeTab.id,
            url: activeTab.url,
            hostname,
            domain: urlObj.hostname.replace(/^www\./, ''),
            registrableDomain: registrable,
            protocol: urlObj.protocol
          });
        } catch (_) {
          sendResponse({ tabId: activeTab.id, url: activeTab.url, hostname: '', domain: '', registrableDomain: '', protocol: '' });
        }
      } else {
        sendResponse(null);
      }
    });
    return true; // async response
  }

  if (message.type === 'AUTOFILL_LOGIN') {
    if (sender.tab) {
      sendResponse({ success: false, reason: 'unauthorized_tab_sender' });
      return false;
    }
    const { tabId, itemUrl, username, password, forceFill } = message;
    if (!tabId) {
      sendResponse({ success: false, reason: 'no_tab_id' });
      return false;
    }

    chrome.tabs.get(tabId, tab => {
      if (chrome.runtime.lastError || !tab) {
        sendResponse({ success: false, reason: 'tab_not_found' });
        return;
      }

      // Security: if tab.url is inaccessible (tabs permission not granted), refuse autofill to prevent phishing bypass
      if (!tab.url) {
        sendResponse({ success: false, reason: 'no_tab_access' });
        return;
      }

      // Strict Anti-Phishing Domain Verification
      // Fails closed: a missing or unparsable domain on either side needs explicit user confirmation (forceFill)
      if (!forceFill) {
        const tabRegistrable = getRegistrableDomain(tab.url);
        const itemRegistrable = getRegistrableDomain(itemUrl);
        // An https credential on a plain http page is treated like a mismatch: the page can be a network-level impostor
        const isDowngrade = /^https:/i.test(String(itemUrl || '').trim()) && /^http:/i.test(tab.url);

        let portMismatch = false;
        if (isLocalOrPrivateHost(tabRegistrable) || isLocalOrPrivateHost(itemRegistrable)) {
          let tabPort = '', itemPort = '';
          try { tabPort = new URL(tab.url).port; } catch (_) {}
          try { itemPort = new URL(itemUrl).port; } catch (_) {}
          if (tabPort && itemPort && tabPort !== itemPort) {
            portMismatch = true;
          }
        }

        if (!tabRegistrable || !itemRegistrable || tabRegistrable !== itemRegistrable || isDowngrade || portMismatch) {
          sendResponse({
            success: false,
            reason: 'domain_mismatch',
            tabDomain: isDowngrade ? `http://${tabRegistrable}` : tabRegistrable,
            itemDomain: isDowngrade ? `https://${itemRegistrable}` : itemRegistrable
          });
          return;
        }
      }

      // Content script re-checks the host so a navigation after this check cannot receive the credentials
      let expectedHost = '';
      try {
        expectedHost = new URL(tab.url).hostname;
      } catch (_) {}

      chrome.scripting.executeScript(
        {
          target: { tabId },
          files: ['content.js']
        },
        () => {
          if (chrome.runtime.lastError) {
            sendResponse({ success: false, reason: 'scripting_unavailable', error: chrome.runtime.lastError.message });
            return;
          }
          chrome.tabs.sendMessage(tabId, { type: 'DO_AUTOFILL', username, password, expectedHost }, res => {
            if (chrome.runtime.lastError) {
              sendResponse({ success: false, reason: 'content_script_unavailable', error: chrome.runtime.lastError.message });
            } else {
              sendResponse(res || { success: true });
            }
          });
        }
      );
    });
    return true; // async response
  }

  if (message.type === 'SCHEDULE_CLIPBOARD_CLEAR') {
    const seconds = Number(message.seconds) || 0;
    if (seconds > 0 && chrome.alarms) {
      chrome.alarms.create('sp-clear-clipboard', {
        when: Date.now() + seconds * 1000
      });
      sendResponse({ success: true });
    } else {
      sendResponse({ success: false });
    }
    return false;
  }
});

async function clearClipboardOffscreen() {
  const offscreenUrl = 'offscreen.html';
  if (typeof chrome !== 'undefined' && chrome.offscreen) {
    try {
      let hasDoc = false;
      if (chrome.runtime.getContexts) {
        const contexts = await chrome.runtime.getContexts({
          contextTypes: ['OFFSCREEN_DOCUMENT'],
          documentUrls: [chrome.runtime.getURL(offscreenUrl)]
        }).catch(() => []);
        hasDoc = Boolean(contexts && contexts.length > 0);
      }
      if (!hasDoc) {
        await chrome.offscreen.createDocument({
          url: offscreenUrl,
          reasons: ['CLIPBOARD'],
          justification: 'Clear copied password from clipboard'
        });
      }
      try {
        await chrome.runtime.sendMessage({ type: 'EXEC_CLEAR_CLIPBOARD' });
      } catch (_) {}
      await chrome.offscreen.closeDocument().catch(() => {});
    } catch (err) {
      console.warn('Offscreen clear clipboard failed:', err);
    }
  }
}

if (typeof chrome !== 'undefined' && chrome.alarms && chrome.alarms.onAlarm) {
  chrome.alarms.onAlarm.addListener(async alarm => {
    if (alarm.name === 'sp-clear-clipboard') {
      await clearClipboardOffscreen();
    }
    // The '1day' session keeps the MEK in storage.local; drop it at expiry even if the panel is never reopened
    if (alarm.name === 'sp-session-expire') {
      await chrome.storage.local.remove('sp_active_session').catch(() => {});
      if (chrome.storage && chrome.storage.session) {
        await chrome.storage.session.remove('sp_active_session').catch(() => {});
      }
    }
  });
}
