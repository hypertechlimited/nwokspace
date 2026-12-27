/**
 * @file docTemplates.ts
 * @description Starter document templates for fast structured authoring in nWokspace Docs.
 */

export interface DocTemplate {
  id: string;
  name: string;
  summary: string;
  defaultTitle: string;
  html: string;
  previewText: string;
}

export const DOC_TEMPLATES: DocTemplate[] = [
  {
    id: 'blank',
    name: 'Blank Document',
    summary: 'Clean slate with no scaffolding.',
    defaultTitle: 'Untitled Document',
    html: '<p></p>',
    previewText: 'Empty collaborative document',
  },
  {
    id: 'meeting',
    name: 'Meeting Notes',
    summary: 'Agenda, attendees, decisions, and action items.',
    defaultTitle: 'Meeting Notes',
    html: [
      '<h1>Meeting Notes</h1>',
      '<p><strong>Date:</strong> — · <strong>Attendees:</strong> —</p>',
      '<h2>Agenda</h2>',
      '<ul><li>Topic one</li><li>Topic two</li></ul>',
      '<h2>Key Decisions</h2>',
      '<blockquote><p>Summarize agreed outcomes clearly.</p></blockquote>',
      '<h2>Action Items</h2>',
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Owner — Next step</p></li><li data-type="taskItem" data-checked="false"><p>Follow up before next sync</p></li></ul>',
    ].join(''),
    previewText: 'Agenda, decisions, and assigned action items.',
  },
  {
    id: 'spec',
    name: 'Technical Spec',
    summary: 'Context, design goals, architecture, and risks.',
    defaultTitle: 'Technical Specification',
    html: [
      '<h1>Technical Specification</h1>',
      '<h2>Context &amp; Problem</h2>',
      '<p>Describe why this change is needed and what success looks like.</p>',
      '<h2>Goals &amp; Non-Goals</h2>',
      '<ul><li>Goal: Fast, zero-knowledge, local-first workflow</li><li>Non-goal: Centralized storage or telemetry</li></ul>',
      '<h2>Design Overview</h2>',
      '<p>Outline core data structures, edge cases, and failure handling.</p>',
      '<h2>Rollout Checklist</h2>',
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Verify encryption and backup compatibility</p></li><li data-type="taskItem" data-checked="false"><p>Review mobile and keyboard navigation</p></li></ul>',
    ].join(''),
    previewText: 'Problem statement, goals, architecture, and rollout checklist.',
  },
  {
    id: 'weekly',
    name: 'Weekly Review',
    summary: 'Highlights, blockers, and next week priorities.',
    defaultTitle: 'Weekly Review',
    html: [
      '<h1>Weekly Review</h1>',
      '<h2>Completed Highlights</h2>',
      '<ul><li>Shipped milestone or key outcome</li></ul>',
      '<h2>Open Blockers</h2>',
      '<ul><li>Dependency or decision needed</li></ul>',
      '<h2>Priorities for Next Week</h2>',
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Top priority #1</p></li><li data-type="taskItem" data-checked="false"><p>Top priority #2</p></li></ul>',
    ].join(''),
    previewText: 'Highlights, open blockers, and top priorities for next week.',
  },
  {
    id: 'runbook',
    name: 'Incident Runbook',
    summary: 'Severity, timeline, mitigation steps, and postmortem.',
    defaultTitle: 'Incident Runbook',
    html: [
      '<h1>Incident Runbook</h1>',
      '<p><strong>Severity:</strong> — · <strong>Status:</strong> Investigating</p>',
      '<h2>Symptoms &amp; Impact</h2>',
      '<p>Describe affected workflows and scope.</p>',
      '<h2>Mitigation Steps</h2>',
      '<ol><li>Confirm local backup snapshot exists</li><li>Isolate failing peer or relay</li><li>Verify recovery state</li></ol>',
      '<h2>Timeline</h2>',
      '<ul><li>00:00 — Issue detected</li></ul>',
      '<h2>Follow-up Tasks</h2>',
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Document root cause and regression check</p></li></ul>',
    ].join(''),
    previewText: 'Symptoms, mitigation steps, timeline, and follow-up tasks.',
  },
];
