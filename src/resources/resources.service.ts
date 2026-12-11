import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { isValidObjectId } from '../common/object-id.util';
import { CreateResourceDto } from './dto/resource.dto';

const SYSTEM_RESOURCES = [
  {
    slug: 'quickstart-first-automation',
    title: 'Quickstart: Build Your First Automation',
    description:
      'Step-by-step guide to creating a scheduled or webhook-triggered automation backed by live agents and workflows.',
    category: 'guide',
    readTime: '5 min read',
    featured: true,
    url: null,
    content: `# Quickstart: Build Your First Automation

Automations let you run agents and system workflows on a schedule or in response to incoming webhooks.

## 1. Create an Automation
1. Navigate to **Automations** in the left sidebar and click **New Automation**.
2. Choose a target **Agent** or **Platform Workflow**.
3. Pick a trigger:
   - **Schedule**: Configure a standard 5-field cron expression (e.g. \`0 9 * * 1-5\` for weekdays at 9:00 AM) using your preferred timezone.
   - **Webhook**: Generates a unique endpoint at \`/automations/webhook/<id>\` protected by your \`x-webhook-secret\` header.

## 2. Inject Environment Variables
Reference encrypted workspace secrets from **Environment Variables** inside your JSON payload using double curly braces:
\`\`\`json
{
  "apiEndpoint": "https://api.example.com/v1/report",
  "token": "{{env.REPORT_API_KEY}}"
}
\`\`\`

## 3. Test in Sandbox
Click **Test** to run a sandbox execution tagged with \`source: sandbox\`, inspect outputs and latency, then switch the status to **Active**.`,
  },
  {
    slug: 'connecting-llm-providers',
    title: 'Connecting Cloud & Local LLM Providers',
    description:
      'Configure Google Gemini, Groq, OpenAI, Ollama, and LM Studio with AES-256-GCM encrypted credentials and live model discovery.',
    category: 'guide',
    readTime: '4 min read',
    featured: true,
    url: null,
    content: `# Connecting Cloud & Local LLM Providers

AWAS supports both cloud LLM providers and local hardware inference daemons with zero-config switching.

## Cloud Providers
- Open **LLM Connections** (or **Tools & Integrations → Integrations**).
- Expand **Google Gemini**, **Groq**, or **OpenAI**, enter your API key, and click **Test Handshake** to verify live connectivity.
- Click **Save Config** to encrypt your key with AES-256-GCM in the Secure Vault.

## Local Hardware (LM Studio & Ollama)
- Start LM Studio on \`http://127.0.0.1:1234/v1\` or Ollama on \`http://127.0.0.1:11434\`.
- Click **Sync Models** to discover currently loaded local models and set your default execution model.`,
  },
  {
    slug: 'platform-rest-api-reference',
    title: 'AWAS Platform API Reference',
    description:
      'Authenticate programmatic requests using Personal Access Tokens (PATs) and invoke agents, automations, and tool sandboxes over HTTP.',
    category: 'api',
    readTime: '8 min read',
    featured: false,
    url: null,
    content: `# AWAS Platform API Reference

## Authentication
Generate a Personal Access Token (\`awas_pat_...\`) in **Settings → Security** and pass it in the \`Authorization\` header:

\`\`\`bash
curl -X GET https://<your-awas-domain>/api/auth/profile \\
  -H "Authorization: Bearer awas_pat_your_token_here"
\`\`\`

## Core Endpoints
- \`GET /agents\` — List accessible workspace agents
- \`POST /ai/agents/:id/generate\` — Run an agent synchronously
- \`POST /ai/agents/:id/stream\` — Stream SSE tokens and tool events
- \`POST /automations/:id/trigger\` — Trigger an automation on demand
- \`POST /automations/webhook/:slugOrId\` — External webhook trigger (\`x-webhook-secret\`)
- \`POST /ai/tools/:id/execute\` — Execute a registered tool with user credentials`,
  },
  {
    slug: 'environment-variables-and-secrets',
    title: 'Environment Variables & Secure Vault',
    description:
      'Store API keys and configuration parameters encrypted with AES-256-GCM and interpolate them safely at runtime.',
    category: 'guide',
    readTime: '4 min read',
    featured: false,
    url: null,
    content: `# Environment Variables & Secure Vault

All secrets stored under **Environment Variables** are encrypted at rest with **AES-256-GCM** before being persisted to the Secure Vault.

## Scopes
- **Global**: Available across every automation and tool execution.
- **Production / Development**: Override Global values for environment-specific endpoints or tokens.

## Interpolation Syntax
Use \`{{env.VARIABLE_NAME}}\` inside Automation input payloads or Tool Sandbox JSON inputs. Resolution occurs server-side right before execution so raw secrets are never logged in client state.`,
  },
  {
    slug: 'webhook-triggers-and-payload-schemas',
    title: 'Webhook Triggers & Payload Validation',
    description:
      'Trigger automations from GitHub, Slack, CI pipelines, or custom services with shared-secret authentication.',
    category: 'api',
    readTime: '6 min read',
    featured: false,
    url: null,
    content: `# Webhook Triggers & Payload Validation

## Calling a Webhook Automation
Send a \`POST\` request with a JSON body and your automation's secret header:

\`\`\`bash
curl -X POST https://<your-awas-domain>/api/automations/webhook/<automation-id> \\
  -H "Content-Type: application/json" \\
  -H "x-webhook-secret: <your-webhook-secret>" \\
  -d '{"topic": "Weekly metrics summary"}'
\`\`\`

## Execution Auditing
Every webhook invocation records a run entry in **Automations → Logs** with \`triggerSource: "webhook"\`, measured duration, and full output or error diagnostics.`,
  },
  {
    slug: 'observability-traces-and-evaluations',
    title: 'Observability Traces & Automated Scoring',
    description:
      'Inspect multi-step agent spans, filter execution timelines, build benchmark datasets, and run live quality scorers.',
    category: 'tutorial',
    readTime: '7 min read',
    featured: true,
    url: null,
    content: `# Observability Traces & Automated Scoring

Use **Traces** to debug latency, inspect tool inputs/outputs, and evaluate agent output quality.

## Filtering & Deep Linking
- Filter by **Time Range** (1h, 6h, 24h, 7d), **Status**, or **Entity Type**.
- Click the link icon on any trace header to copy a direct URL (\`?traceId=...\`) to share with teammates.

## Datasets & Evaluations
- Capture real production inputs and outputs into a **Dataset** via **Save to Dataset**.
- Run registered quality scorers from the **Evaluate** modal to inspect and persist evaluation scores.`,
  },
  {
    slug: 'marketplace-publishing-and-credits',
    title: 'Publishing & Installing Marketplace Items',
    description:
      'Share custom agents with your workspace or community, configure pricing, track installs, and collect verified user reviews.',
    category: 'community',
    readTime: '5 min read',
    featured: false,
    url: null,
    content: `# Publishing & Installing Marketplace Items

## Publishing an Agent
1. Open **Marketplace** and click **Publish Agent** (or publish directly from **Agents Repository**).
2. Configure your agent's name, category, model, instructions, and pricing (\`Free\` or credit/USD price).

## Credits & Purchases
Paid items verify workspace credits or a saved payment method in the **Billing** ledger, generate a downloadable invoice receipt, and permanently unlock the item on your account.`,
  },
  {
    slug: 'tool-connectors-and-sandbox',
    title: 'Configuring Tool Connectors & Live Sandbox',
    description:
      'Connect GitHub, Slack, Exa Search, Google Sheets, SQL, or custom MCP servers and test tools interactively.',
    category: 'tutorial',
    readTime: '6 min read',
    featured: false,
    url: null,
    content: `# Configuring Tool Connectors & Live Sandbox

## Setting Up Connectors
1. Navigate to **Tools & Integrations → Connections**.
2. Choose a connector (GitHub, Slack, Exa, Google Sheets, SQL, or Custom MCP), save your credentials, and click **Test Connection** to run a live handshake check.

## Interactive Sandbox
Open any tool from **Internal Tools** and click **Sandbox** to inspect its JSON input schema and execute it live with your authenticated connector credentials.`,
  },
];

@Injectable()
export class ResourcesService {
  private systemSeeded = false;
  private seedInFlight: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  private async ensureSystemResourcesSeeded() {
    if (this.systemSeeded) return;
    if (this.seedInFlight) return this.seedInFlight;

    this.seedInFlight = (async () => {
      const count = await this.prisma.resource.count({
        where: { isSystem: true },
      });
      if (count > 0) {
        this.systemSeeded = true;
        return;
      }

      for (const item of SYSTEM_RESOURCES) {
        await this.prisma.resource
          .upsert({
            where: { slug: item.slug },
            update: {},
            create: {
              ...item,
              isSystem: true,
              userId: null,
              bookmarkedBy: [],
            },
          })
          .catch(() => {});
      }
      this.systemSeeded = true;
    })().finally(() => {
      this.seedInFlight = null;
    });

    return this.seedInFlight;
  }

  private serialize(row: any, userId?: string | null) {
    const bookmarkedBy = Array.isArray(row.bookmarkedBy) ? row.bookmarkedBy : [];
    return {
      id: row.id,
      slug: row.slug,
      title: row.title,
      description: row.description,
      category: row.category,
      readTime: row.readTime || '5 min read',
      featured: Boolean(row.featured),
      url: row.url || null,
      content: row.content || '',
      isSystem: Boolean(row.isSystem),
      isOwner: Boolean(userId && row.userId && String(row.userId) === String(userId)),
      isBookmarked: Boolean(userId && bookmarkedBy.includes(String(userId))),
      bookmarkCount: bookmarkedBy.length,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async findAll(userId: string, category?: string, query?: string) {
    await this.ensureSystemResourcesSeeded();

    const rows = await this.prisma.resource.findMany({
      where: {
        OR: [{ isSystem: true }, { userId }],
        ...(category && category !== 'all' && category !== 'bookmarked'
          ? { category }
          : {}),
      },
      orderBy: [{ featured: 'desc' }, { createdAt: 'desc' }],
    });

    let serialized = rows.map((r) => this.serialize(r, userId));

    if (category === 'bookmarked') {
      serialized = serialized.filter((r) => r.isBookmarked);
    }

    if (query?.trim()) {
      const q = query.trim().toLowerCase();
      serialized = serialized.filter(
        (r) =>
          r.title.toLowerCase().includes(q) ||
          r.description.toLowerCase().includes(q) ||
          r.content.toLowerCase().includes(q),
      );
    }

    return serialized;
  }

  async create(userId: string, dto: CreateResourceDto) {
    const baseSlug = dto.title
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)/g, '');
    const slug = `${baseSlug || 'resource'}-${Date.now().toString(36)}`;

    const created = await this.prisma.resource.create({
      data: {
        slug,
        title: dto.title.trim(),
        description: dto.description.trim(),
        category: dto.category,
        readTime: dto.readTime?.trim() || '3 min read',
        url: dto.url?.trim() || null,
        content: dto.content?.trim() || '',
        featured: Boolean(dto.featured),
        isSystem: false,
        userId,
        bookmarkedBy: [userId],
      },
    });

    return this.serialize(created, userId);
  }

  async toggleBookmark(userId: string, id: string) {
    if (!isValidObjectId(id)) {
      throw new NotFoundException('Resource not found');
    }
    const existing = await this.prisma.resource.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Resource not found');
    if (!existing.isSystem && String(existing.userId) !== String(userId)) {
      throw new ForbiddenException('You do not have permission to access this private resource');
    }

    const current = Array.isArray(existing.bookmarkedBy)
      ? existing.bookmarkedBy
      : [];
    const hasBookmark = current.includes(userId);
    const next = hasBookmark
      ? current.filter((uid) => uid !== userId)
      : [...current, userId];

    const updated = await this.prisma.resource.update({
      where: { id },
      data: { bookmarkedBy: next },
    });

    return this.serialize(updated, userId);
  }

  async remove(userId: string, id: string) {
    if (!isValidObjectId(id)) {
      throw new NotFoundException('Resource not found');
    }
    const existing = await this.prisma.resource.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Resource not found');
    if (existing.isSystem || String(existing.userId) !== String(userId)) {
      throw new ForbiddenException('You can only delete your own workspace resources');
    }

    await this.prisma.resource.delete({ where: { id } });
    return { deleted: true, id };
  }
}
