#!/usr/bin/env node
/**
 * Idempotent repair & backfill script for `Workflow.nodes` (`taskNode` entries).
 *
 * Root cause: An older version of `TaskNode.jsx` (prior to commit f500394) ran
 * `if (!assignedAgent) updateNodeData(id, { assignedAgent: list[0].name })` on mount,
 * stamping whichever agent happened to be first in `listAgents()` (e.g. "SEO Agent",
 * "Breakdown Report Agent", "GitHub Repository Agent") onto every opened Mastra workflow.
 * Meanwhile `migrate-mastra-workflows.js` created `taskNode`s with empty `agentId`/`assignedAgent`.
 *
 * Usage:
 *   node scripts/repair-workflow-task-agents.js --dry-run
 *   node scripts/repair-workflow-task-agents.js
 */
require('dotenv').config();
const { PrismaClient } = require('@prisma/client');

const prisma = new PrismaClient();
const DRY_RUN = process.argv.includes('--dry-run');

// Exact per-step mapping for multi-agent code workflows (from awas-ai-agents/src/mastra/workflows/)
const STEP_AGENT_OVERRIDES = {
  'production-manager-workflow': {
    'analysis-of-screenplay': 'screenplay-analysis-agent',
    'breakdown-report': 'breakdown-report-agent',
    'contracts-as-per-cast': 'cast-contracts-agent',
    'call-sheet-and-schedule': 'call-sheet-schedule-agent',
  },
};

// Exact participating agent IDs for catalogue workflows (from catalogue-workflows.ts)
const CATALOGUE_WORKFLOW_AGENTS = {
  'WF-ENT-01': ['ENT-01', 'ENT-02', 'ENT-18'],
  'WF-ENT-02': ['ENT-02', 'ENT-03'],
  'WF-ENT-03': ['ENT-04', 'ENT-05', 'ENT-06', 'ENT-07', 'ENT-08', 'ENT-09', 'ENT-10'],
  'WF-ENT-04': ['ENT-09', 'ENT-11', 'ENT-12', 'ENT-13'],
  'WF-ENT-05': ['ENT-14', 'ENT-15', 'ENT-16', 'ENT-17'],
  'WF-ENT-06': ['ENT-18', 'MKT-01', 'MKT-02', 'MKT-04', 'MKT-05', 'MKT-06'],
  'WF-PRD-01': ['PRD-01', 'PRD-02', 'PRD-03', 'PRD-10'],
  'WF-PRD-02': ['PRD-03', 'PRD-02', 'PRD-04'],
  'WF-PRD-03': ['PRD-05', 'PRD-06', 'PRD-07'],
  'WF-PRD-04': ['PRD-06', 'PRD-07', 'PRD-09'],
  'WF-PRD-05': ['PRD-08', 'PRD-10'],
  'WF-PRD-06': ['PRD-09', 'PRD-06', 'OPS-01', 'OPS-02'],
  'WF-MKT-01': ['MKT-01', 'MKT-05', 'MKT-03', 'MKT-06'],
  'WF-MKT-02': ['MKT-02', 'MKT-03', 'MKT-05'],
  'WF-MKT-03': ['MKT-01', 'MKT-04', 'MKT-06', 'OPS-01'],
  'WF-OPS-01': ['OPS-01', 'OPS-02', 'PRD-09'],
  'WF-OPS-02': ['OPS-02', 'PRD-06', 'OPS-03'],
  'WF-OPS-03': ['OPS-05', 'OPS-06', 'PRD-04'],
  'WF-OPS-04': ['OPS-04', 'PRD-06'],
};

// Exact single-agent mapping for non-catalogue Mastra workflows (tool-only workflows intentionally omitted)
const SINGLE_AGENT_WORKFLOWS = {
  'browser-workflow': 'browser-agent',
  'creative-generator-workflow': 'creative-generator-agent',
  'csv-questions-workflow': 'csv-questions-agent',
  'customer-feedback-workflow': 'customer-feedback-agent',
  'deep-search-workflow': 'deep-search-agent',
  'docs-chatbot-workflow': 'docs-chatbot-agent',
  'flash-cards-workflow': 'flash-cards-agent',
  'gemma-workflow': 'gemma-agent',
  'github-pr-workflow': 'github-pr-agent',
  'google-sheets-workflow': 'google-sheets-agent',
  'mcp-workflow': 'mcp-agent',
  'pdf-chat-workflow': 'pdf-chat-agent',
  'react-native-workflow': 'react-native-agent',
  'slack-workflow': 'slack-agent',
  'text-to-sql-workflow': 'text-to-sql-agent',
  'video-idea-gen-workflow': 'video-idea-gen0agent',
  'weather-workflow': 'weather-agent',
  'youtube-chat-workflow': 'youtube-chat-agent',
};

const KNOWN_STALE_AUTO_ASSIGNED = new Set([
  'seo agent',
  'breakdown report agent',
  'github repository agent',
]);

function formatSlug(slug) {
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function extractAgentIdFromDescription(desc) {
  const text = String(desc || '');
  const paren = text.match(/\(([a-z0-9][a-z0-9-]*-agent)(?:\s*\|[^)]*)?\)/i);
  if (paren?.[1]) return paren[1].trim();
  return '';
}

function resolveExpectedAgents(baseWorkflowId, stepKey, stepDesc, wfDesc) {
  const stepMap = STEP_AGENT_OVERRIDES[baseWorkflowId];
  if (stepMap && stepMap[stepKey]) {
    const id = stepMap[stepKey];
    return { primaryId: id, allIds: [id] };
  }

  const fromDesc = extractAgentIdFromDescription(stepDesc);
  if (fromDesc) {
    return { primaryId: fromDesc, allIds: [fromDesc] };
  }

  const catAgents = CATALOGUE_WORKFLOW_AGENTS[baseWorkflowId];
  if (Array.isArray(catAgents) && catAgents.length > 0) {
    return { primaryId: catAgents[0], allIds: catAgents };
  }

  const wfDescAgents = String(wfDesc || '').match(/\(Agents:\s*([^)]+)\)/i);
  if (wfDescAgents?.[1]) {
    const ids = wfDescAgents[1].split(',').map((s) => s.trim()).filter(Boolean);
    if (ids.length > 0) return { primaryId: ids[0], allIds: ids };
  }

  const single = SINGLE_AGENT_WORKFLOWS[baseWorkflowId];
  if (single) {
    return { primaryId: single, allIds: [single] };
  }

  return null;
}

async function main() {
  const agents = await prisma.agent.findMany({
    select: { id: true, mastraAgentId: true, name: true },
  });
  const agentByKey = new Map();
  for (const a of agents) {
    if (a.mastraAgentId) agentByKey.set(String(a.mastraAgentId).toLowerCase(), a);
    if (a.id) agentByKey.set(String(a.id).toLowerCase(), a);
  }

  const lookupName = (agentId) => {
    if (!agentId) return '';
    const found = agentByKey.get(String(agentId).toLowerCase());
    return found?.name || formatSlug(agentId);
  };

  const workflows = await prisma.workflow.findMany({
    select: {
      id: true,
      workflowId: true,
      mastraWorkflowId: true,
      clonedFrom: true,
      source: true,
      name: true,
      description: true,
      nodes: true,
      schema: true,
    },
    orderBy: { workflowId: 'asc' },
  });

  let updatedWorkflows = 0;
  let updatedTasks = 0;

  for (const wf of workflows) {
    const isMastra = wf.source === 'mastra' || Boolean(wf.mastraWorkflowId);
    const isClone = wf.source === 'clone' || Boolean(wf.clonedFrom);
    if (!isMastra && !isClone) continue; // Leave user-built studio workflows untouched

    const baseWorkflowId = wf.mastraWorkflowId || wf.clonedFrom || wf.workflowId;
    const nodes = Array.isArray(wf.nodes) ? wf.nodes : [];
    if (nodes.length === 0) continue;

    let wfChanged = false;
    const changes = [];
    const nextNodes = nodes.map((node) => {
      if (!node || node.type !== 'taskNode') return node;
      const data = node.data && typeof node.data === 'object' ? { ...node.data } : {};
      const stepKey = String(data.stepId || data.name || data.title || '').trim();
      const expected = resolveExpectedAgents(baseWorkflowId, stepKey, data.description || data.taskDescription, wf.description);
      if (!expected) return node;

      const curAgentId = String(data.agentId || '').trim();
      const curAssigned = String(data.assignedAgent || '').trim();
      const curAssignedLower = curAssigned.toLowerCase();
      const expectedName = lookupName(expected.primaryId);
      const expectedIds = expected.allIds;

      // On cloned workflows, preserve explicit user assignments (any node with agentId,
      // or a non-empty assignedAgent that isn't one of the historical auto-assigned defaults)
      if (isClone && (curAgentId || (curAssigned && !KNOWN_STALE_AUTO_ASSIGNED.has(curAssignedLower)))) {
        return node;
      }

      const idsDiffer =
        expectedIds.length > 1
          ? JSON.stringify(Array.isArray(data.agentIds) ? data.agentIds : []) !== JSON.stringify(expectedIds)
          : Boolean(data.agentIds);

      const needsUpdate =
        curAgentId.toLowerCase() !== expected.primaryId.toLowerCase() ||
        curAssigned !== expectedName ||
        idsDiffer;

      if (!needsUpdate) return node;

      wfChanged = true;
      updatedTasks += 1;
      changes.push(
        `  ${stepKey}: "${curAssigned || '(empty)'}" [${curAgentId || '-'}] -> "${expectedName}" [${expectedIds.join(', ')}]`
      );

      data.agentId = expected.primaryId;
      data.assignedAgent = expectedName;
      if (expectedIds.length > 1) {
        data.agentIds = expectedIds;
      } else {
        delete data.agentIds;
      }

      return { ...node, data };
    });

    if (wfChanged) {
      updatedWorkflows += 1;
      console.log(`${DRY_RUN ? '[DRY-RUN] ' : ''}[${wf.workflowId}] (${wf.source || '?'}) "${wf.name}"`);
      changes.forEach((c) => console.log(c));
      if (!DRY_RUN) {
        await prisma.workflow.update({
          where: { id: wf.id },
          data: { nodes: nextNodes },
        });
      }
    }
  }

  console.log(`\nDone (${DRY_RUN ? 'DRY RUN' : 'APPLIED'}): ${updatedWorkflows} workflows, ${updatedTasks} task nodes updated.`);
}

main()
  .catch((err) => {
    console.error('Repair failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
