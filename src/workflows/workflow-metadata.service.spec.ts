import { NotFoundException } from '@nestjs/common';
import { WorkflowMetadataService } from './workflow-metadata.service';

describe('WorkflowMetadataService security guards', () => {
  let service: WorkflowMetadataService;
  let prisma: any;

  const ownerId = '507f1f77bcf86cd799439011';
  const attackerId = '507f1f77bcf86cd799439022';

  beforeEach(() => {
    prisma = {
      workflow: {
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
      },
      agent: {
        findMany: jest.fn(),
        update: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
      },
    };
    service = new WorkflowMetadataService(prisma);
  });

  it('throws NotFoundException on uninstallWorkflow when caller never installed the workflow (preventing private schema exfiltration)', async () => {
    prisma.workflow.findUnique.mockResolvedValue({
      id: 'wf-db-1',
      workflowId: 'wf-private-1',
      mastraWorkflowId: 'wf-private-1',
      ownerId,
      isPublished: false,
      nodes: [{ id: 'secret-node' }],
      edges: [],
      owner: { name: 'Victim', email: 'victim@example.com' },
      installedBy: [],
    });

    await expect(
      service.uninstallWorkflow('wf-private-1', attackerId),
    ).rejects.toThrow(NotFoundException);
    expect(prisma.workflow.update).not.toHaveBeenCalled();
  });

  it('never auto-installs private third-party agents or paid agents during syncWorkflowAgentsToUserInstalledBy', async () => {
    prisma.agent.findMany.mockResolvedValue([
      {
        id: 'ag-private',
        mastraAgentId: 'victim-private-agent',
        name: 'Victim Private',
        ownerId,
        isPublished: false,
        price: 'Free',
        installedBy: [],
      },
      {
        id: 'ag-paid',
        mastraAgentId: 'victim-paid-agent',
        name: 'Victim Paid',
        ownerId,
        isPublished: true,
        price: '$49',
        installedBy: [],
      },
      {
        id: 'ag-free-pub',
        mastraAgentId: 'public-free-agent',
        name: 'Public Free',
        ownerId,
        isPublished: true,
        price: 'Free',
        installedBy: [],
      },
    ]);
    prisma.agent.update.mockResolvedValue({});

    const attackerWorkflow = {
      id: 'wf-attacker',
      ownerId: attackerId,
      isPublished: false,
      nodes: [
        { type: 'agentNode', data: { agentId: 'victim-private-agent' } },
        { type: 'agentNode', data: { agentId: 'victim-paid-agent' } },
        { type: 'agentNode', data: { agentId: 'public-free-agent' } },
      ],
    };

    await (service as any).syncWorkflowAgentsToUserInstalledBy(attackerWorkflow, {
      ownerId: attackerId,
      owner: { name: 'Attacker', email: 'attacker@example.com' },
    });

    // Only the published free agent should be synced; private and paid agents must be skipped
    expect(prisma.agent.update).toHaveBeenCalledTimes(1);
    expect(prisma.agent.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ag-free-pub' },
      }),
    );
  });
});
