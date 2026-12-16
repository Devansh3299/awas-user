#!/usr/bin/env node
/**
 * Idempotent migration script:
 * Syncs all existing platform-owned Mastra workflows into AWAS MongoDB (`awas.workflow`),
 * assigning ownership to:
 *   - User _id:         ObjectId("6a631d60ee62e39cbc608503") (santosh2221994@gmail.com)
 *   - Organization _id: ObjectId("6aae71357e9b524d13eab09c")
 * Preserves existing published status (from legacy marketplaceItem) and installations (from marketplaceInstall).
 * Also backfills `ownerId` / `owner` on any legacy Studio workflows that only have `userId`.
 */
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();

const TARGET_OWNER_ID = '6a631d60ee62e39cbc608503';
const TARGET_ORG_ID = '6aae71357e9b524d13eab09c';
const MASTRA_BASE_URL = (
  process.env.MASTRA_BASE_URL ||
  process.env.MASTRA_API_URL ||
  'http://127.0.0.1:4111'
).replace(/\/+$/, '');

function isInternalOrDuplicateWorkflow(wf, seenIds) {
  const id = String(wf?.id || '').trim();
  if (!id) return true;
  if (wf?.isProcessorWorkflow === true) return true;
  if (/-(input|output)-processor$/i.test(id)) return true;
  // Skip camelCase alias duplicates (e.g. weatherWorkflow when weather-workflow exists), preserving WF-* IDs
  if (/[a-z][A-Z]/.test(id) && !id.includes('-')) {
    const kebab = id.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
    if (seenIds.has(kebab)) return true;
  }
  return false;
}

function deriveCategoryFromId(wfId) {
  const id = String(wfId || '').toUpperCase();
  if (id.startsWith('WF-ENT-')) return 'Entertainment';
  if (id.startsWith('WF-PRD-')) return 'Productivity';
  if (id.startsWith('WF-MKT-')) return 'Marketing';
  if (id.startsWith('WF-OPS-')) return 'Operations';
  return 'Workflow';
}

function buildCanvasFromSteps(wfId, wf, agentNameById = new Map()) {
  const stepsObj = wf?.steps && typeof wf.steps === 'object' ? wf.steps : {};
  const stepEntries = Object.entries(stepsObj);
  if (stepEntries.length === 0) {
    return { nodes: [], edges: [] };
  }

  const wfDescAgentsMatch = String(wf?.description || '').match(/\(Agents:\s*([^)]+)\)/i);
  const wfAgentIds = wfDescAgentsMatch?.[1]
    ? wfDescAgentsMatch[1].split(',').map((s) => s.trim()).filter(Boolean)
    : Array.isArray(wf?.metadata?.agents)
      ? wf.metadata.agents.map((s) => String(s).trim()).filter(Boolean)
      : [];

  const nodes = [
    {
      id: `trigger-${wfId}`,
      type: 'triggerNode',
      position: { x: 60, y: 200 },
      data: {
        triggers: [{ type: 'Manual', icon: 'Hand', active: true }],
      },
    },
  ];
  const edges = [];

  let prevId = `trigger-${wfId}`;
  stepEntries.forEach(([stepKey, step], idx) => {
    const nodeId = `step-${wfId}-${idx}`;
    const desc = step?.description || `Execute workflow step ${stepKey}`;
    const descAgentMatch = String(desc).match(/\(([a-z0-9][a-z0-9-]*-agent)(?:\s*\|[^)]*)?\)/i);
    const explicitStepAgent = step?.agentId || step?.metadata?.agentId || descAgentMatch?.[1]?.trim() || '';
    const stepMetaAgents = Array.isArray(step?.metadata?.agents)
      ? step.metadata.agents.map((s) => String(s).trim()).filter(Boolean)
      : [];
    const stepAgentId = explicitStepAgent || stepMetaAgents[0] || wfAgentIds[0] || '';
    const stepAgentName = stepAgentId
      ? agentNameById.get(String(stepAgentId).toLowerCase()) ||
        String(stepAgentId).replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase())
      : '';
    const multiAgentIds = !explicitStepAgent
      ? stepMetaAgents.length > 1
        ? stepMetaAgents
        : wfAgentIds.length > 1
          ? wfAgentIds
          : []
      : [];
    nodes.push({
      id: nodeId,
      type: 'taskNode',
      position: { x: 380 + idx * 340, y: 200 },
      data: {
        name: step?.id || stepKey,
        description: desc,
        stepId: step?.id || stepKey,
        ...(stepAgentId ? { agentId: stepAgentId, assignedAgent: stepAgentName } : {}),
        ...(multiAgentIds.length > 1 ? { agentIds: multiAgentIds } : {}),
      },
    });
    edges.push({
      id: `e-${prevId}-${nodeId}`,
      source: prevId,
      target: nodeId,
      type: 'smoothstep',
      style: { stroke: '#6366f1', strokeWidth: 2 },
    });
    prevId = nodeId;
  });

  return { nodes, edges };
}

async function main() {
  const user = await prisma.user.findUnique({
    where: { id: TARGET_OWNER_ID },
    select: { id: true, name: true, email: true, organizationId: true },
  });
  if (!user) {
    throw new Error(`Target user ${TARGET_OWNER_ID} not found in AWAS DB`);
  }

  const org = await prisma.organization.findUnique({
    where: { id: TARGET_ORG_ID },
    select: { id: true, name: true },
  });
  if (!org) {
    throw new Error(`Target organization ${TARGET_ORG_ID} not found in AWAS DB`);
  }

  const ownerInfo = {
    name: user.name || user.email.split('@')[0],
    email: user.email,
  };

  console.log(`Target owner: ${ownerInfo.name} <${ownerInfo.email}> (${user.id})`);
  console.log(`Target org:   ${org.name} (${org.id})`);

  // Fetch live Mastra workflows + stored workflows
  const [wfRes, storedRes] = await Promise.all([
    fetch(`${MASTRA_BASE_URL}/api/workflows`, { headers: { 'Content-Type': 'application/json' } }),
    fetch(`${MASTRA_BASE_URL}/api/stored/workflows`, {
      headers: { 'Content-Type': 'application/json' },
    }).catch(() => null),
  ]);

  if (!wfRes.ok) {
    throw new Error(`Failed to fetch Mastra /api/workflows: HTTP ${wfRes.status}`);
  }

  const rawWorkflows = await wfRes.json();
  const runtimeList = Array.isArray(rawWorkflows)
    ? rawWorkflows
    : Object.entries(rawWorkflows ?? {}).map(([key, val]) => ({
        id: val?.id || key,
        ...(val ?? {}),
      }));

  const storedMap = new Map();
  if (storedRes && storedRes.ok) {
    const storedJson = await storedRes.json().catch(() => ({}));
    const list = Array.isArray(storedJson?.workflows)
      ? storedJson.workflows
      : Array.isArray(storedJson)
        ? storedJson
        : [];
    for (const sw of list) {
      if (sw?.id) storedMap.set(sw.id, sw);
    }
  }

  // Load any legacy published workflow listings from marketplaceItem
  const legacyPublished = await prisma.marketplaceItem.findMany({
    where: { type: 'workflow', isPublished: true },
  });
  const legacyPublishedMap = new Map();
  for (const item of legacyPublished) {
    legacyPublishedMap.set(item.itemId, item);
  }

  // Load any legacy installs from marketplaceInstall raw collection
  const legacyInstallsByItem = new Map();
  try {
    const rawInstalls = await prisma.$runCommandRaw({
      find: 'marketplaceInstall',
      filter: { itemType: 'workflow' },
    });
    const docs = rawInstalls?.cursor?.firstBatch || [];
    for (const doc of docs) {
      const uid = doc.userId?.$oid || String(doc.userId || '');
      if (!uid || !doc.itemId) continue;
      const installer = await prisma.user
        .findUnique({ where: { id: uid }, select: { id: true, name: true, email: true } })
        .catch(() => null);
      if (!installer) continue;
      const list = legacyInstallsByItem.get(doc.itemId) || [];
      if (!list.some((e) => e.userId === installer.id)) {
        list.push({
          userId: installer.id,
          userName: installer.name || installer.email.split('@')[0],
          userEmail: installer.email,
          installedAt: doc.installedAt?.$date ? new Date(doc.installedAt.$date) : new Date(),
        });
        legacyInstallsByItem.set(doc.itemId, list);
      }
    }
  } catch (err) {
    console.warn('Note reading legacy marketplaceInstall:', err.message);
  }

  const dbAgents = await prisma.agent.findMany({ select: { id: true, mastraAgentId: true, name: true } }).catch(() => []);
  const agentNameById = new Map();
  for (const a of dbAgents) {
    if (a.mastraAgentId && a.name) agentNameById.set(String(a.mastraAgentId).toLowerCase(), a.name);
    if (a.id && a.name) agentNameById.set(String(a.id).toLowerCase(), a.name);
  }

  const allRuntimeIds = new Set(runtimeList.map((w) => String(w?.id || '').trim().toLowerCase()));
  const eligibleList = runtimeList.filter((w) => !isInternalOrDuplicateWorkflow(w, allRuntimeIds));

  console.log(`Found ${eligibleList.length} eligible Mastra platform workflows (filtered from ${runtimeList.length}).`);

  let createdCount = 0;
  let updatedCount = 0;

  for (const rt of eligibleList) {
    const mastraWorkflowId = String(rt.id || '').trim();
    if (!mastraWorkflowId) continue;

    const stored = storedMap.get(mastraWorkflowId);
    const legacyPub = legacyPublishedMap.get(mastraWorkflowId);
    const legacyInstalls = legacyInstallsByItem.get(mastraWorkflowId) || [];

    const schemaPayload = {
      steps: rt.steps ?? {},
      allSteps: rt.allSteps ?? rt.steps ?? {},
      stepGraph: Array.isArray(rt.stepGraph) ? rt.stepGraph : [],
      inputSchema: rt.inputSchema ?? stored?.inputSchema ?? null,
      outputSchema: rt.outputSchema ?? stored?.outputSchema ?? null,
      stateSchema: rt.stateSchema ?? stored?.stateSchema ?? null,
      requestContextSchema: stored?.requestContextSchema ?? null,
      metadata: rt.metadata ?? stored?.metadata ?? {},
      options: rt.options ?? {},
      isProcessorWorkflow: Boolean(rt.isProcessorWorkflow),
      graph: Array.isArray(stored?.graph) ? stored.graph : undefined,
      source: 'mastra',
    };

    const existing = await prisma.workflow.findFirst({
      where: {
        OR: [{ workflowId: mastraWorkflowId }, { mastraWorkflowId }],
      },
    });

    const isPublished = Boolean(existing?.isPublished || legacyPub?.isPublished);
    const publishedAt =
      existing?.publishedAt || (legacyPub ? legacyPub.createdAt : isPublished ? new Date() : null);
    const lastPublishedAt =
      existing?.lastPublishedAt || (legacyPub ? legacyPub.updatedAt : isPublished ? new Date() : null);

    const existingInstalls = Array.isArray(existing?.installedBy) ? existing.installedBy : [];
    const mergedInstalls = [...existingInstalls];
    for (const inst of legacyInstalls) {
      if (!mergedInstalls.some((e) => String(e.userId) === String(inst.userId))) {
        mergedInstalls.push(inst);
      }
    }

    const existingNodes = Array.isArray(existing?.nodes) ? existing.nodes : [];
    const existingEdges = Array.isArray(existing?.edges) ? existing.edges : [];
    const fallbackCanvas =
      existingNodes.length > 0
        ? { nodes: existingNodes, edges: existingEdges }
        : buildCanvasFromSteps(mastraWorkflowId, rt, agentNameById);

    const category =
      legacyPub?.category ||
      existing?.category ||
      (rt.metadata && typeof rt.metadata.category === 'string' ? rt.metadata.category : null) ||
      deriveCategoryFromId(mastraWorkflowId);

    if (existing) {
      await prisma.workflow.update({
        where: { id: existing.id },
        data: {
          mastraWorkflowId,
          name: rt.name || existing.name || mastraWorkflowId,
          description: rt.description || existing.description || '',
          category,
          price: legacyPub?.price || existing.price || 'Free',
          tags: legacyPub?.tags?.length ? legacyPub.tags : existing.tags,
          origin: rt.origin || existing.origin || 'code',
          schema: schemaPayload,
          nodes: fallbackCanvas.nodes,
          edges: fallbackCanvas.edges,
          userId: TARGET_OWNER_ID,
          ownerId: TARGET_OWNER_ID,
          organizationId: TARGET_ORG_ID,
          owner: ownerInfo,
          isPublished,
          publishedAt,
          lastPublishedAt,
          installedBy: mergedInstalls,
          source: 'mastra',
        },
      });
      updatedCount++;
    } else {
      await prisma.workflow.create({
        data: {
          workflowId: mastraWorkflowId,
          mastraWorkflowId,
          name: rt.name || mastraWorkflowId,
          description: rt.description || '',
          category,
          price: legacyPub?.price || 'Free',
          rating: legacyPub?.rating || '5.0',
          tags: legacyPub?.tags || [],
          version: '1.0.0',
          origin: rt.origin || 'code',
          schema: schemaPayload,
          nodes: fallbackCanvas.nodes,
          edges: fallbackCanvas.edges,
          userId: TARGET_OWNER_ID,
          ownerId: TARGET_OWNER_ID,
          organizationId: TARGET_ORG_ID,
          owner: ownerInfo,
          isPublished,
          publishedAt,
          lastPublishedAt,
          installedBy: mergedInstalls,
          source: 'mastra',
        },
      });
      createdCount++;
    }
  }

  // Backfill any existing Studio workflows that lack ownerId or owner info
  const studioWorkflows = await prisma.workflow.findMany({
    where: {
      OR: [{ ownerId: null }, { owner: null }],
    },
  });
  let backfilledCount = 0;
  for (const wf of studioWorkflows) {
    const ownerUser = await prisma.user
      .findUnique({
        where: { id: wf.userId },
        select: { id: true, name: true, email: true, organizationId: true },
      })
      .catch(() => null);
    if (!ownerUser) continue;
    await prisma.workflow.update({
      where: { id: wf.id },
      data: {
        ownerId: ownerUser.id,
        organizationId: ownerUser.organizationId || null,
        owner: {
          name: ownerUser.name || ownerUser.email.split('@')[0],
          email: ownerUser.email,
        },
      },
    });
    backfilledCount++;
  }

  console.log(
    `Migration complete: created=${createdCount}, updated=${updatedCount}, backfilledStudio=${backfilledCount}`,
  );
}

main()
  .catch((err) => {
    console.error('Migration failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
