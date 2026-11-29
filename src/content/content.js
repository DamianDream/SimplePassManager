/**
 * Content Script for SimplePass Manager
 * Safely fills login credentials into active page forms and dispatches synthetic input events.
 */

if (!window.__spContentLoaded) {
  window.__spContentLoaded = true;

  function triggerInputEvents(element, value) {
  element.value = value;
  element.dispatchEvent(new Event('input', { bubbles: true, cancelable: true }));
  element.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  element.dispatchEvent(new Event('blur', { bubbles: true, cancelable: true }));
}

function autofillCredentials(username, password) {
  // Security guard: do not fill credentials in hidden or background tabs
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    return false;
  }

  const passwordInputs = Array.from(document.querySelectorAll('input[type="password"]')).filter(
    el => !el.disabled &&
      el.offsetParent !== null &&
      el.getAttribute('autocomplete') !== 'one-time-code'
  );

  let success = false;

  if (passwordInputs.length > 0) {
    const pwdInput = passwordInputs[0];
    triggerInputEvents(pwdInput, password);
    success = true;

    // Search for the closest username / email field before this password input
    const form = pwdInput.closest('form') || document.body;
    const candidates = Array.from(
      form.querySelectorAll('input[type="text"], input[type="email"], input[autocomplete*="username"], input:not([type])')
    ).filter(el => !el.disabled && el.offsetParent !== null && el !== pwdInput && el.getAttribute('autocomplete') !== 'one-time-code');

    if (username && candidates.length > 0) {
      // Pick the candidate immediately preceding the password input or matching username/login/email
      let bestCandidate = candidates.find(
        c => /(?:user|login|email|account|username|userid|user_id|user-id)\b/i.test(c.name || '') ||
             /(?:user|login|email|account|username|userid|user_id|user-id)\b/i.test(c.id || '')
      );
      if (!bestCandidate) {
        bestCandidate = candidates[0];
      }
      triggerInputEvents(bestCandidate, username);
    }
  }

  return success;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // Reject messages from other web pages or other tabs
  if (sender.id !== chrome.runtime.id || sender.tab) {
    return;
  }

  if (message.type === 'DO_AUTOFILL') {
    // Page navigated between the background domain check and this fill
    if (message.expectedHost && message.expectedHost !== window.location.hostname) {
      sendResponse({ success: false, reason: 'host_changed' });
      return;
    }
    const filled = autofillCredentials(message.username, message.password);
    sendResponse({ success: filled });
  } else if (message.type === 'GET_PAGE_FAVICON') {
    const iconLink = document.querySelector(
      'link[rel="icon"], link[rel="shortcut icon"], link[rel="apple-touch-icon"], link[rel*="icon"]'
    );
    const iconUrl = iconLink ? iconLink.href : (window.location.origin + '/favicon.ico');
    sendResponse({ faviconUrl: iconUrl, origin: window.location.origin, host: window.location.host });
  }
});
}
