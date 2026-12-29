// Dashboard Logic

// Constants
const STATS_KEY = 'extension_stats';
const BLOCKED_COUNTRIES_KEY = 'blocked_countries';
const BLOCKED_REGIONS_KEY = 'blocked_regions';

let blockedCountries = [];
let blockedRegions = [];

function isCountryBlocked(country) {
  if (!country) return false;
  if (blockedCountries.includes(country)) return true;
  if (blockedRegions.length && typeof WORLD_REGIONS !== 'undefined') {
    const lc = country.toLowerCase();
    for (const regId of blockedRegions) {
      const reg = WORLD_REGIONS[regId];
      if (reg && reg.countrySet && reg.countrySet.has(lc)) return true;
    }
  }
  return false;
}

// DOM Elements
const els = {
  totalUsers: document.getElementById('totalUsers'),
  totalCountriesCount: document.getElementById('totalCountriesCount'),
  mapContainer: document.getElementById('mapContainer'),
  mapLoading: document.getElementById('mapLoading'),
  tooltip: document.getElementById('mapTooltip'),
  tooltipFlag: document.getElementById('tooltipFlag'),
  tooltipCountry: document.getElementById('tooltipCountry'),
  tooltipCount: document.getElementById('tooltipCount'),
  countryList: document.getElementById('countryList'),
  emptyState: document.getElementById('emptyState'),
  resetModal: document.getElementById('resetModal'),
  confirmResetBtn: document.getElementById('confirmReset'),
  cancelResetBtn: document.getElementById('cancelReset')
};

// --- Telemetry & Analytics ---
function trackDashboardEvent(name, data) {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
      chrome.runtime.sendMessage({
        type: 'sendTelemetry',
        url: '/dashboard',
        eventName: name,
        data
      }).catch(() => {});
    }
  } catch (_) {}
}

// --- Helpers ---





function formatCount(num) {
  return new Intl.NumberFormat().format(num);
}

// --- Map Rendering ---

async function loadAndRenderMap(countryCounts) {
  try {
    // Load SVG map from local file
    const mapUrl = (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.getURL)
      ? chrome.runtime.getURL('world-map.svg')
      : 'world-map.svg';
    const res = await fetch(mapUrl);
    if (!res.ok) throw new Error('Failed to load map');
    
    const svgText = await res.text();
    els.mapContainer.innerHTML = svgText;
    
    // Process map interaction
    const svg = els.mapContainer.querySelector('svg');
    if (!svg) return;

    // Aggregate counts by ISO code so each SVG territory receives its true, full count exactly once without alias collisions
    const isoData = {};
    for (const [countryName, count] of Object.entries(countryCounts || {})) {
      if (!count || count <= 0) continue;
      const flag = COUNTRY_FLAGS[countryName];
      if (!flag) continue;
      const iso = getIsoCodeFromEmoji(flag);
      if (!iso) continue;

      if (!isoData[iso]) {
        const canonical = (typeof ISO_TO_CANONICAL !== 'undefined' && ISO_TO_CANONICAL[iso]) || { name: countryName, flag };
        isoData[iso] = {
          countryName: canonical.name,
          flag: canonical.flag,
          count: 0
        };
      }
      isoData[iso].count += count;
    }

    const countsList = Object.values(isoData).map(d => d.count);
    const maxCount = countsList.length > 0 ? Math.max(...countsList, 1) : 1;

    // Apply colors to countries
    Object.entries(isoData).forEach(([iso, data]) => {
      // Find element by ID (ISO code) - map uses lowercase
      // Could be a <path> directly or a <g> (group) containing multiple paths
      const element = svg.getElementById(iso.toLowerCase());
      if (element) {
        // Logarithmic scale for better visual distribution
        const intensity = Math.ceil((Math.log(data.count + 1) / Math.log(maxCount + 1)) * 8);
        const heatClass = `heat-${Math.max(1, Math.min(8, intensity))}`;
        element.classList.add(heatClass);
        element.classList.add('highlighted');
        element.dataset.country = data.countryName;
        element.dataset.count = data.count;
        element.dataset.flag = data.flag;

        // If it's a group, also add heat class and data attributes to child paths for tooltip hover
        if (element.tagName.toLowerCase() === 'g') {
          element.querySelectorAll('path').forEach(childPath => {
            childPath.classList.add(heatClass);
            childPath.classList.add('highlighted');
            childPath.dataset.country = data.countryName;
            childPath.dataset.count = data.count;
            childPath.dataset.flag = data.flag;
          });
        }
      }
    });
    
    // Event Listeners for Tooltip
    svg.addEventListener('mousemove', (e) => {
      const path = e.target.closest('path');
      if (path && path.dataset.country) {
        showTooltip(e, path.dataset.country, path.dataset.flag, path.dataset.count);
      } else {
        // Also check if path is inside a group with data
        const group = e.target.closest('g[data-country]');
        if (group) {
          showTooltip(e, group.dataset.country, group.dataset.flag, group.dataset.count);
        } else {
          hideTooltip();
        }
      }
    });
    
    svg.addEventListener('mouseleave', hideTooltip);
    
  } catch (e) {
    els.mapContainer.innerHTML = `<div class="map-error">Failed to load map: ${e.message}</div>`;
  }
}

function showTooltip(e, country, flag, count) {
  els.tooltip.hidden = false;
  // Use Twemoji image instead of text flag mainly for Windows support
  els.tooltipFlag.innerHTML = `<img src="${getTwemojiUrl(flag)}" alt="${flag}" style="width:1.5em; height:auto; display:block;">`;
  const isBlocked = isCountryBlocked(country);
  els.tooltipCountry.innerHTML = `${country}${isBlocked ? ' <span class="tooltip-badge-blocked">Blocked</span>' : ''}`;
  els.tooltipCount.textContent = `${formatCount(parseInt(count))} accounts`;
  
  // Positioning
  const x = e.clientX;
  const y = e.clientY;
  
  // Prevent overflow
  const rect = els.tooltip.getBoundingClientRect();
  const winWidth = window.innerWidth;
  const winHeight = window.innerHeight;
  
  let left = x + 15;
  let top = y + 15;
  
  if (left + rect.width > winWidth) left = x - rect.width - 15;
  if (top + rect.height > winHeight) top = y - rect.height - 15;
  
  els.tooltip.style.left = `${left}px`;
  els.tooltip.style.top = `${top}px`;
}

function hideTooltip() {
  els.tooltip.hidden = true;
}

// --- Block Management ---

function toggleBlockCountry(countryName) {
  const isBlocked = blockedCountries.includes(countryName);
  if (isBlocked) {
    blockedCountries = blockedCountries.filter(c => c !== countryName);
  } else {
    blockedCountries.push(countryName);
  }

  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    chrome.storage.local.set({ [BLOCKED_COUNTRIES_KEY]: blockedCountries }, () => {
      // Notify active tabs so filters apply immediately
      if (chrome.tabs && chrome.tabs.query) {
        chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }, (tabs) => {
          for (const tab of tabs) {
            chrome.tabs.sendMessage(tab.id, {
              type: 'blockedCountriesUpdate',
              countries: blockedCountries
            }).catch(() => {});
          }
        });
      }
    });
  }

  trackDashboardEvent('country_toggled', { country: countryName, action: isBlocked ? 'unblock' : 'block' });
  updateCountryBlockButtons();
}

const BLOCKED_ICON_SVG = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg> Blocked';

function updateCountryBlockButtons() {
  document.querySelectorAll('.country-block-btn').forEach(btn => {
    const country = btn.dataset.country;
    if (!country) return;
    const isBlocked = isCountryBlocked(country);
    btn.classList.toggle('is-blocked', isBlocked);
    btn.innerHTML = isBlocked ? BLOCKED_ICON_SVG : 'Block';
    btn.title = isBlocked ? `Unblock ${country}` : `Block posts from ${country}`;
  });
}

// --- List Rendering ---

function renderCountryList(sortedData) {
  els.countryList.innerHTML = '';
  
  if (sortedData.length === 0) {
    els.emptyState.hidden = false;
    return;
  }
  
  els.emptyState.hidden = true;
  const maxCount = sortedData[0].count; // Highest count for bar width
  
  const fragment = document.createDocumentFragment();
  
  sortedData.forEach((item, index) => {
    const div = document.createElement('div');
    div.className = 'country-item';
    
    // Rank logic
    let rankClass = 'country-rank';
    if (index < 3) rankClass += ' top-3';
    
    // Bar width percentage
    const barWidth = (item.count / maxCount) * 100;
    const isBlocked = isCountryBlocked(item.country);
    
    div.innerHTML = `
      <div class="${rankClass}">#${index + 1}</div>
      <div class="country-flag">
        <img src="${getTwemojiUrl(item.flag)}" alt="${item.flag}" loading="lazy">
      </div>
      <div class="country-info">
        <div style="display:flex;justify-content:space-between;align-items:center;">
          <span class="country-name"></span>
          <span class="country-count">${formatCount(item.count)}</span>
        </div>
        <div class="country-bar">
          <div class="country-bar-fill" style="width: ${barWidth}%"></div>
        </div>
      </div>
      <button class="country-block-btn ${isBlocked ? 'is-blocked' : ''}" data-country="${item.country}" title="${isBlocked ? `Unblock ${item.country}` : `Block posts from ${item.country}`}">
        ${isBlocked ? BLOCKED_ICON_SVG : 'Block'}
      </button>
    `;
    
    div.querySelector('.country-name').textContent = item.country;
    
    const blockBtn = div.querySelector('.country-block-btn');
    if (blockBtn) {
      blockBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleBlockCountry(item.country);
      });
    }
    
    // Add hover highlighting link to map
    const iso = getIsoCodeFromEmoji(item.flag);
    if (iso) {
      const isoLower = iso.toLowerCase();
      div.dataset.iso = isoLower;
      
      div.addEventListener('mouseenter', () => {
        const svg = els.mapContainer.querySelector('svg');
        if (!svg) return;
        const element = svg.getElementById(isoLower);
        if (element) {
          element.classList.add('hovered');
        }
      });
      
      div.addEventListener('mouseleave', () => {
        const svg = els.mapContainer.querySelector('svg');
        if (!svg) return;
        const element = svg.getElementById(isoLower);
        if (element) {
          element.classList.remove('hovered');
        }
      });
    }

    fragment.appendChild(div);
  });
  
  els.countryList.appendChild(fragment);
}

// --- Main Init ---

function setupShareButton(totalScanned, countryArray, totalCountries) {
  const btn = document.getElementById('shareBtn');
  if (!btn) return;
  
  btn.addEventListener('click', () => {
    trackDashboardEvent('share_clicked');
    const rankLabels = ['1.', '2.', '3.'];
    const top3 = countryArray.slice(0, 3).map((c, i) => `${rankLabels[i]} ${c.flag} ${c.country} (${formatCount(c.count)} accounts)`).join('\n');
    
    const text = `Timeline Geography breakdown on X:\n${totalCountries}/195 countries & regions represented.\n\nTop locations:\n${top3}\n\nhttps://chromewebstore.google.com/detail/xtwitter-country-flags-bl/dgodabjkaifjlhpcapiohikkklnailla\n\n#Analytics #DataViz`;
    
    const url = 'https://twitter.com/intent/tweet?text=' + encodeURIComponent(text);
    const width = 600;
    const height = 550;
    const left = (window.screen.width / 2) - (width / 2);
    const top = (window.screen.height / 2) - (height / 2);
    
    window.open(url, '_blank', `width=${width},height=${height},left=${left},top=${top},resizable=yes,scrollbars=yes`);
  });
}

function setupSearchFilter() {
  const searchInput = document.getElementById('countrySearchInput');
  if (!searchInput) return;
  searchInput.addEventListener('input', (e) => {
    const q = e.target.value.toLowerCase().trim();
    document.querySelectorAll('#countryList .country-item').forEach(item => {
      const name = item.querySelector('.country-name')?.textContent?.toLowerCase() || '';
      item.style.display = name.includes(q) ? 'flex' : 'none';
    });
  });
}

function setupResetButton() {
  const btn = document.getElementById('resetBtn');
  if (!btn) return;
  
  btn.addEventListener('click', () => {
    els.resetModal.hidden = false;
  });

  els.cancelResetBtn.addEventListener('click', () => {
    els.resetModal.hidden = true;
  });

  els.confirmResetBtn.addEventListener('click', () => {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      chrome.storage.local.set({ [STATS_KEY]: { hiddenPosts: 0, blockedAccounts: 0, seenCountries: {}, totalScanned: 0, shownMilestones: [] } }, () => {
        window.location.reload();
      });
    } else {
      window.location.reload();
    }
  });

  // Close on backdrop click
  els.resetModal.querySelector('.modal-backdrop').addEventListener('click', () => {
    els.resetModal.hidden = true;
  });
}

function setupChangelogModal() {
  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('update') === 'true') {
    const changelogModal = document.getElementById('changelogModal');
    if (changelogModal) {
      changelogModal.hidden = false;

      // Track active visible time spent reading the Update / Founder Note modal
      let activeMs = 0;
      let visibleStart = document.visibilityState === 'visible' ? Date.now() : null;
      let hasLoggedOpen = false;
      let hasLoggedExit = false;

      const logOpenIfVisible = () => {
        if (!hasLoggedOpen && document.visibilityState === 'visible') {
          hasLoggedOpen = true;
          visibleStart = Date.now();
          trackDashboardEvent('changelog_opened', { version: '1.2.3' });
        }
      };
      logOpenIfVisible();

      const flushActiveTime = () => {
        if (visibleStart !== null) {
          activeMs += Date.now() - visibleStart;
          visibleStart = document.visibilityState === 'visible' ? Date.now() : null;
        }
      };

      const logChangelogExit = (exitAction) => {
        if (hasLoggedExit || !hasLoggedOpen) return;
        hasLoggedExit = true;
        flushActiveTime();
        const activeSeconds = Math.round(activeMs / 1000);
        const bucket = activeSeconds < 3 ? '<3s_skim' : activeSeconds < 10 ? '3-10s_glance' : activeSeconds < 30 ? '10-30s_read' : '30s+_deep_read';
        trackDashboardEvent('changelog_engagement', {
          version: '1.2.3',
          active_seconds: activeSeconds,
          read_bucket: bucket,
          exit_action: exitAction
        });
      };

      document.addEventListener('visibilitychange', () => {
        if (changelogModal.hidden) return;
        if (document.visibilityState === 'visible') {
          logOpenIfVisible();
          visibleStart = Date.now();
        } else {
          flushActiveTime();
        }
      });

      window.addEventListener('beforeunload', () => {
        if (!changelogModal.hidden) logChangelogExit('tab_closed');
      });

      const closeBtn = document.getElementById('closeChangelog');
      if (closeBtn) {
        closeBtn.addEventListener('click', () => {
          logChangelogExit('dismiss_clicked');
          changelogModal.hidden = true;
          if (typeof chrome !== 'undefined' && chrome.storage?.local) {
            chrome.storage.local.set({
              last_seen_changelog_version: '1.2.3',
              pending_changelog_version: null
            });
          }
        });
      }

      const reviewBtn = changelogModal.querySelector('.review-btn-link');
      if (reviewBtn) {
        reviewBtn.addEventListener('click', () => {
          flushActiveTime();
          trackDashboardEvent('review_clicked', {
            source: 'update_v122',
            active_seconds_before_click: Math.round(activeMs / 1000)
          });
        });
      }

      const kofiChangelogBtn = changelogModal.querySelector('.kofi-btn-link');
      if (kofiChangelogBtn) {
        kofiChangelogBtn.addEventListener('click', () => {
          flushActiveTime();
          logChangelogExit('kofi_clicked');
        });
      }
    }
  }
}

function setupKofiModal() {
  const backdrop = document.getElementById('kofi-modal-backdrop');
  const closeBtn = document.getElementById('kofi-modal-close');
  const iframe = document.getElementById('kofi-embed-iframe');
  const fallbackLink = document.querySelector('.kofi-fallback-link');

  if (!backdrop || !iframe) return;

  const KOFI_EMBED_URL = 'https://ko-fi.com/incconutwo/?hidefeed=true&widget=true&embed=true';
  let modalOpenedAt = null;
  let currentSource = 'unknown';

  function openModal(e) {
    if (e) e.preventDefault();
    const link = e?.currentTarget;
    let source = 'dashboard';
    try {
      if (link && link.href) {
        const u = new URL(link.href);
        source = u.searchParams.get('ref') || 'dashboard';
      }
    } catch (_) {}

    currentSource = source;
    modalOpenedAt = Date.now();
    trackDashboardEvent('kofi_clicked', { source });

    if (!iframe.src || iframe.src === 'about:blank' || iframe.src !== KOFI_EMBED_URL) {
      iframe.src = KOFI_EMBED_URL;
    }
    backdrop.classList.add('is-open');
    backdrop.setAttribute('aria-hidden', 'false');
  }

  function closeModal() {
    if (!backdrop.classList.contains('is-open')) return;
    backdrop.classList.remove('is-open');
    backdrop.setAttribute('aria-hidden', 'true');
    if (modalOpenedAt) {
      const durationSec = Math.round((Date.now() - modalOpenedAt) / 1000);
      trackDashboardEvent('kofi_modal_closed', {
        source: currentSource,
        duration_seconds: durationSec
      });
      modalOpenedAt = null;
    }
  }

  // Bind to all Ko-fi links across the site except the fallback external link
  document.querySelectorAll('a[href*="ko-fi.com/incconutwo"]:not(.kofi-fallback-link)').forEach(link => {
    link.addEventListener('click', openModal);
  });

  if (fallbackLink) {
    fallbackLink.addEventListener('click', () => {
      trackDashboardEvent('kofi_external_fallback', { source: currentSource });
    });
  }

  if (closeBtn) closeBtn.addEventListener('click', closeModal);

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) closeModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && backdrop.classList.contains('is-open')) {
      closeModal();
    }
  });
}

function applyAccentColor(rgbStr) {
  if (!rgbStr) return;
  document.documentElement.style.setProperty('--x-accent-rgb', rgbStr);
  document.documentElement.style.setProperty('--x-blue', `rgb(${rgbStr})`);
  document.documentElement.style.setProperty('--x-blue-hover', `rgba(${rgbStr}, 0.9)`);
  document.documentElement.style.setProperty('--x-blue-light', `rgba(${rgbStr}, 0.12)`);
}

async function init() {
  // Load data
  let stats = { seenCountries: {}, totalScanned: 0 };
  if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    const res = await chrome.storage.local.get([STATS_KEY, BLOCKED_COUNTRIES_KEY, BLOCKED_REGIONS_KEY, 'x_accent_rgb']);
    if (res.x_accent_rgb) {
      applyAccentColor(res.x_accent_rgb);
    }
    stats = res[STATS_KEY] || stats;
    blockedCountries = Array.isArray(res[BLOCKED_COUNTRIES_KEY]) ? res[BLOCKED_COUNTRIES_KEY].map(c => resolveCountryName(c) || c) : [];
    blockedRegions = Array.isArray(res[BLOCKED_REGIONS_KEY]) ? res[BLOCKED_REGIONS_KEY] : [];

    // Listen for storage changes from popup or in-page settings
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local') {
          let updated = false;
          if (changes.x_accent_rgb) {
            applyAccentColor(changes.x_accent_rgb.newValue);
          }
          if (changes[BLOCKED_COUNTRIES_KEY]) {
            blockedCountries = (changes[BLOCKED_COUNTRIES_KEY].newValue || []).map(c => resolveCountryName(c) || c);
            updated = true;
          }
          if (changes[BLOCKED_REGIONS_KEY]) {
            blockedRegions = changes[BLOCKED_REGIONS_KEY].newValue || [];
            updated = true;
          }
          if (updated) {
            updateCountryBlockButtons();
          }
        }
      });
    }
  } else {
    // Mock data for local development/testing
    stats = {
      seenCountries: {
        'United States': 142,
        'United Kingdom': 88,
        'Japan': 45,
        'Germany': 31,
        'Canada': 18,
        'France': 12,
        'Australia': 9,
        'Brazil': 7
      },
      totalScanned: 352
    };
  }
  
  const seenCountries = stats.seenCountries || {};
  const totalScanned = stats.totalScanned || 0;
  
  // Update Header Stats
  els.totalUsers.textContent = formatCount(totalScanned);
  const headerCountEl = document.getElementById('headerUsersCount');
  if (headerCountEl) {
    headerCountEl.textContent = formatCount(totalScanned) + ' Accounts';
  }
  // Normalize seen countries to canonical names (e.g. USA -> United States) to prevent split/overwritten counts
  const aggregatedSeenCountries = {};
  for (const [country, count] of Object.entries(seenCountries)) {
    if (!count || count <= 0) continue;
    const canonical = typeof getCanonicalCountryName === 'function' ? getCanonicalCountryName(country) : country;
    aggregatedSeenCountries[canonical] = (aggregatedSeenCountries[canonical] || 0) + count;
  }

  if (els.totalCountriesCount) {
    els.totalCountriesCount.textContent = Object.keys(aggregatedSeenCountries).length;
  }
  
  // Transform data for map & list
  const countryArray = Object.entries(aggregatedSeenCountries).map(([country, count]) => ({
    country,
    count,
    flag: COUNTRY_FLAGS[country] || '🏳️'
  }));
  
  // Sort by count desc
  countryArray.sort((a, b) => b.count - a.count);
  
  // Render
  renderCountryList(countryArray);

  // Update Top Location Card
  const topCountryNameEl = document.getElementById('topCountryName');
  const topCountryFlagEl = document.getElementById('topCountryFlag');
  const topCountryCountEl = document.getElementById('topCountryCount');
  if (topCountryNameEl && countryArray.length > 0) {
    const top = countryArray[0];
    topCountryNameEl.textContent = top.country;
    if (topCountryFlagEl) {
      topCountryFlagEl.innerHTML = `<img src="${getTwemojiUrl(top.flag)}" alt="${top.flag}" style="width:24px;height:auto;display:block;">`;
    }
    if (topCountryCountEl) {
      topCountryCountEl.textContent = `${formatCount(top.count)} accounts`;
    }
  } else if (topCountryNameEl) {
    topCountryNameEl.textContent = 'None yet';
  }
  setupSearchFilter();
  setupShareButton(totalScanned, countryArray, Object.keys(aggregatedSeenCountries).length);
  setupResetButton();
  setupChangelogModal();
  setupKofiModal();

  // Animate Global Exploration Progress
  const goalPercentage = document.getElementById('goalPercentage');
  const goalProgressFill = document.getElementById('goalProgressFill');
  
  if (goalPercentage && goalProgressFill) {
    const pct = Math.min(100, Math.round((countryArray.length / 195) * 100));
    goalPercentage.textContent = `${pct}%`;
    
    // Set a very slight delay so the transition triggers and animates from 0%
    setTimeout(() => {
      goalProgressFill.style.width = `${pct}%`;
    }, 100);
  }

  await loadAndRenderMap(aggregatedSeenCountries);
  trackDashboardEvent('dashboard_open');
}

document.addEventListener('DOMContentLoaded', init);
