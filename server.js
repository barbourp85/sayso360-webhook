'use strict';
const express = require('express');
const fetch = require('node-fetch');

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const GHL_KEY = () => process.env.GHL_API_KEY;
const GHL_LOC = () => process.env.GHL_LOCATION_ID;

// ─── GHL API helpers ─────────────────────────────────────────────────────────
let lastCall = 0;
async function ghl(method, path, body) {
  const wait = 600 - (Date.now() - lastCall);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastCall = Date.now();

  const opts = {
    method,
    headers: {
      'Authorization': 'Bearer ' + GHL_KEY(),
      'Version': '2021-07-28',
      'Content-Type': 'application/json',
    },
  };
  if (body) opts.body = JSON.stringify(body);

  const res = await fetch('https://services.leadconnectorhq.com' + path, opts);
  if (!res.ok) {
    const text = await res.text();
    throw new Error('GHL ' + method + ' ' + path + ' -> ' + res.status + ': ' + text.substring(0, 200));
  }
  return res.json();
}

async function getContact(id) {
  const data = await ghl('GET', '/contacts/' + id);
  return data.contact || data;
}

async function updateContact(id, customFields) {
  const url = 'https://services.leadconnectorhq.com/contacts/' + id;
  const wait = 600 - (Date.now() - lastCall);
  if (wait > 0) await new Promise(r => setTimeout(r, wait));
  lastCall = Date.now();
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      'Authorization': 'Bearer ' + GHL_KEY(),
      'Version': '2021-07-28',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ customFields }),
  });
  const text = await res.text();
  if (!res.ok) console.error('[ghl] updateContact failed:', res.status, text.substring(0, 200));
  else console.log('[ghl] updateContact OK:', id);
  return text;
}

async function addTag(id, tag) {
  return ghl('POST', '/contacts/' + id + '/tags', { tags: [tag] });
}

async function removeTag(id, tag) {
  return ghl('DELETE', '/contacts/' + id + '/tags', { tags: Array.isArray(tag) ? tag : [tag] });
}

async function addNote(id, body) {
  return ghl('POST', '/contacts/' + id + '/notes', { body });
}

function buildCustomFields(data) {
  const fields = [];
  for (const [key, val] of Object.entries(data)) {
    if (val !== undefined && val !== null && val !== '') {
      fields.push({ key, field_value: String(val) });
    }
  }
  return fields;
}

// ─── Health check ────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'sayso360-webhook', uptime: process.uptime() });
});

// ─── Tracking redirect ──────────────────────────────────────────────────────
app.get('/track/:slug', async (req, res) => {
  const { slug } = req.params;
  const demoUrl = 'https://' + slug + '.pages.dev';

  // Redirect immediately
  res.redirect(301, demoUrl);

  // Fire tag in background
  try {
    // Search for contact by slug
    const searchRes = await fetch(
      'https://services.leadconnectorhq.com/contacts/search/duplicate?' +
      'locationId=' + GHL_LOC() + '&customField.slug=' + encodeURIComponent(slug),
      { headers: { 'Authorization': 'Bearer ' + GHL_KEY(), 'Version': '2021-07-28' } }
    );
    const searchData = await searchRes.json();
    const contact = searchData.contact;

    if (contact && contact.id) {
      await addTag(contact.id, 'sayso360_demo_opened');
      console.log('[track] Tagged', slug, '-> sayso360_demo_opened');
    } else {
      console.log('[track] No contact found for slug:', slug);
    }
  } catch (err) {
    console.error('[track] Error:', err.message);
  }
});

// ─── GHL Webhook handler ────────────────────────────────────────────────────
app.post('/ghl-webhook', async (req, res) => {
  res.json({ received: true });

  const body = req.body || {};
  const type = body.type || body.event || '';
  const contactId = body.contactId || body.contact_id || body.id;
  const tags = body.tags || [];

  console.log('[webhook] Received:', type, 'contact:', contactId);

  try {
    if ((type === 'ContactTagUpdate' || type === 'TagAdded') && tags.includes('sayso360_demo_opened')) {
      await handleDemoOpened(contactId);
    }
    if (type === 'InboundMessage' && contactId) {
      await addTag(contactId, 'replied');
      console.log('[webhook] Inbound — tagged replied:', contactId);
    }
  } catch (err) {
    console.error('[webhook] Error:', err.message);
  }
});

async function handleDemoOpened(contactId) {
  const contact = await getContact(contactId);
  const name = contact.companyName || contact.firstName || 'Lead';
  const phone = contact.phone || '';
  const fields = contact.customFields || [];
  const getField = (key) => fields.find(f => f.key === key || f.fieldKey === key)?.value;
  const demoUrl = getField('demo_site_url') || '';
  const currentCount = parseInt(getField('demo_open_count') || '0', 10);
  const isFirstOpen = currentCount < 1;
  const newCount = currentCount + 1;

  // Update open count + timestamp
  await updateContact(contactId, buildCustomFields({
    demo_open_count: String(newCount),
    demo_last_opened: new Date().toISOString(),
  }));

  if (isFirstOpen) {
    // First open — full alert sequence
    await addNote(contactId, '👀 Demo opened for the first time at ' + new Date().toLocaleString());
    await addTag(contactId, 'sayso360_demo_opened');

    // Create call task
    await ghl('POST', '/contacts/' + contactId + '/tasks', {
      title: 'CALL NOW — ' + name + ' opened their demo',
      dueDate: new Date().toISOString(),
      completed: false,
    });

    // Move pipeline to Call #1
    if (process.env.GHL_OUTBOUND_PIPELINE_ID && process.env.GHL_STAGE_CALL_1) {
      try {
        const searchData = await ghl('GET',
          '/opportunities/search?location_id=' + GHL_LOC() +
          '&contact_id=' + contactId +
          '&pipeline_id=' + process.env.GHL_OUTBOUND_PIPELINE_ID
        );
        const opp = (searchData.opportunities || [])[0];
        if (opp) {
          await ghl('PUT', '/opportunities/' + opp.id, {
            stageId: process.env.GHL_STAGE_CALL_1,
            pipelineId: process.env.GHL_OUTBOUND_PIPELINE_ID,
          });
        }
      } catch (_) {}
    }

    // SMS alert to Patrick
    if (process.env.PATRICK_PHONE) {
      try {
        await fetch('https://services.leadconnectorhq.com/conversations/messages', {
          method: 'POST',
          headers: { 'Authorization': 'Bearer ' + GHL_KEY(), 'Version': '2021-07-28', 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'SMS',
            contactId,
            message: '🚨 ' + name + ' just opened their demo! Call ' + phone + ' now.\nDemo: ' + demoUrl,
          }),
        });
      } catch (_) {}
    }

    console.log('[webhook] First open:', name, '— task + note + alert created');

    // 2-hour follow-up
    setTimeout(async () => {
      try {
        const refreshed = await getContact(contactId);
        if (!(refreshed.tags || []).includes('replied') && !(refreshed.tags || []).includes('sayso360_replied')) {
          await fetch('https://services.leadconnectorhq.com/conversations/messages', {
            method: 'POST',
            headers: { 'Authorization': 'Bearer ' + GHL_KEY(), 'Version': '2021-07-28', 'Content-Type': 'application/json' },
            body: JSON.stringify({
              type: 'SMS',
              contactId,
              message: name + ' — just noticed you checked out the site we built. What did you think?',
            }),
          });
          await addTag(contactId, 'sayso360_followup_sent');
          console.log('[webhook] 2hr follow-up sent to', name);
        }
      } catch (err) {
        console.error('[webhook] Follow-up error:', err.message);
      }
    }, 2 * 60 * 60 * 1000);

  } else {
    // Repeat open — hot lead
    await addTag(contactId, 'sayso360_demo_reopened');
    await addTag(contactId, 'sayso360_hot_lead');
    await addNote(contactId, '🔥 Demo reopened! Total opens: ' + newCount);

    await ghl('POST', '/contacts/' + contactId + '/tasks', {
      title: 'HOT LEAD — ' + name + ' reopened demo (opens: ' + newCount + ')',
      dueDate: new Date().toISOString(),
      completed: false,
    });

    console.log('[webhook] Repeat open #' + newCount + ':', name);
  }
}

// ─── Start ───────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log('SaySo360 webhook server listening on port ' + PORT);
});
