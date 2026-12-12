import {registerMaskTools} from "./mask-tools.js";
import {exportOptionsSchema,parseExportOptions} from "./export-options.js";
import {ticksPerSample,copyClipSelection,pasteClipSelection,type Sequence} from "@mcp-video-studio/contracts";
import {listExportHistory,getExportHistory,queueExport} from './provenance.js';
import {queueArchive,listArchiveJobs} from './archive-jobs.js';
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import manifest from "../../../package.json" with { type: "json" };
const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
import { z } from "zod";
import { asStudioError, StudioException } from "@mcp-video-studio/core";
import { AudioMasterSchema, AnimationNodeSchema, AnimationOperationSchema } from "@mcp-video-studio/contracts";
import type { AnimationDocument, ClipSource, GenerationRequest, ProjectCommand } from "@mcp-video-studio/contracts";
import { featureSchemas, invokeFeature, type FeatureName } from "./features.js";
import { exportProjectArchive, importProjectArchive, inspectProjectArchive } from "./archive.js";
import { createStudioAppHtml } from "./app-view.js";
import type { Gateway } from "./gateway.js";
import type { StudioRuntime } from "./runtime.js";

const APP_URI = "ui://mcp-video-studio/studio-v1.html";

function output(data: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
}

async function invoke(operation: () => Promise<Record<string, unknown>>) {
  try { return output(await operation()); }
  catch (error) {
    const data = { success: false, error: asStudioError(error) };
    return { ...output(data), isError: true };
  }
}

export function createMcpServer(runtime: StudioRuntime, gateway: Gateway): McpServer {
  const server = new McpServer({ name: "mcp-video-studio", version: manifest.version });
  registerMaskTools(server,runtime);
  const projectRevision = { projectPath: z.string().min(1), expectedRevision: z.number().int().nonnegative() };
  const captionStyle = z.object({ fontFamily: z.string().min(1), fontSize: z.number().positive(), color: z.string().min(1), background: z.string().min(1), position: z.enum(["top", "center", "bottom"]), align: z.enum(["left", "center", "right"]) });
  const generationScope = { ...projectRevision, autoActivate: z.boolean().optional(), sequenceId: z.string(), trackId: z.string(), clipId: z.string().optional(), startTick: z.number().int().nonnegative(), durationTick: z.number().int().positive(), name: z.string().min(1) };
  const requestPatch = z.object({ provider: z.string(), model: z.string(), prompt: z.string(), text: z.string(), voiceId: z.string(), language: z.string(), sourceMediaId: z.string(), seed: z.number().int(), outputFormat: z.string(), parameters: z.record(z.string(), z.unknown()) }).partial();

  server.registerTool( "open_studio", {
    title: "Open Video Studio",
    description: "Open the full human video editor. Optionally opens a project path.",
    inputSchema: z.object({ projectPath: z.string().optional() }),
    _meta: { ui: { resourceUri: APP_URI, visibility: ["model"] }, "openai/outputTemplate": APP_URI },
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath }) => invoke(async () => ({ success: true, studioUrl: `${gateway.origin}/?token=${encodeURIComponent(gateway.token)}${projectPath ? `&projectPath=${encodeURIComponent(projectPath)}` : ""}`, ...(projectPath ? await runtime.getProject(projectPath) : await runtime.listProjects()) })));

  server.registerResource( "MCP Video Studio", APP_URI, {
    description: "Interactive multi-track video and animation editor.",
    mimeType: RESOURCE_MIME_TYPE,
    _meta: { ui: { csp: { frameDomains: [gateway.origin] }, prefersBorder: false } }
  }, async () => ({
    contents: [{
      uri: APP_URI,
      mimeType: RESOURCE_MIME_TYPE,
      text: createStudioAppHtml(`${gateway.origin}/?token=${encodeURIComponent(gateway.token)}`),
      _meta: { ui: { csp: { frameDomains: [gateway.origin] }, prefersBorder: false } }
    }]
  }));

  server.registerTool("doctor", {
    title: "Diagnose Video Studio",
    description: "Check FFmpeg, ffprobe, storage, runtime, and configuration.",
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async () => invoke(() => runtime.doctor()));

  server.registerTool("list_projects", {
    description: "List standalone Studio projects in the configured project directory.",
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async () => invoke(() => runtime.listProjects()));

  server.registerTool("create_project", {
    description: "Create a standalone video project with a main sequence, tracks, and export presets.",
    inputSchema: z.object({ name: z.string().min(1), projectPath: z.string().optional() }),
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async ({ name, projectPath }) => invoke(() => runtime.createProject(name, projectPath)));

  server.registerTool("get_project", {
    description: "Read the complete canonical project document and summary.",
    inputSchema: z.object({ projectPath: z.string().min(1) }),
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath }) => invoke(() => runtime.getProject(projectPath)));

  server.registerTool("open_project", {
    description: "Open and validate a standalone project path.",
    inputSchema: z.object({ projectPath: z.string().min(1) }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath }) => invoke(() => runtime.getProject(projectPath)));

  server.registerTool("get_project_summary", {
    description: "Get project summary data and revision. The canonical document is included for clients that need it.",
    inputSchema: z.object({ projectPath: z.string().min(1) }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath }) => invoke(() => runtime.getProject(projectPath)));

  server.registerTool("get_sequence", {
    description: "Read one sequence including tracks, clips, captions, transitions, automation, and markers.",
    inputSchema: z.object({ projectPath: z.string().min(1), sequenceId: z.string().optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath, sequenceId }) => invoke(() => runtime.getSequence(projectPath, sequenceId)));

  server.registerTool("import_media", {
    description: "Import or link media, probe it, and queue proxy, thumbnail, and waveform jobs.",
    inputSchema: z.object({ ...projectRevision, filePath: z.string().min(1), storageMode: z.enum(["managed", "linked"]).default("managed") }),
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async (input) => invoke(() => runtime.import(input)));

  server.registerTool("relink_media", {
    description: "Relink an offline or changed asset to a local file and refresh its hash/probe metadata.",
    inputSchema: z.object({ ...projectRevision, mediaId: z.string(), filePath: z.string() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async (input) => invoke(() => runtime.relink(input)));

  server.registerTool("consolidate_media", {
    description: "Copy linked assets into the portable project asset store.",
    inputSchema: z.object({ ...projectRevision, mediaIds: z.array(z.string()).optional() }), annotations: { destructiveHint: false, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, mediaIds }) => invoke(() => runtime.consolidate({ projectPath, expectedRevision, ...(mediaIds ? { mediaIds } : {}) })));

  server.registerTool("inspect_media", {
    description: "Inspect asset availability, linked-file changes, normalized probes, and resolved paths.",
    inputSchema: z.object({ projectPath: z.string(), mediaIds: z.array(z.string()).optional() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath, mediaIds }) => invoke(() => runtime.inspect(projectPath, mediaIds)));

  server.registerTool("get_cache_status", {
    description: "Inspect persistent render-cache usage and the configured byte budget for a project.",
    inputSchema: z.object({ projectPath: z.string().min(1) }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath }) => invoke(() => runtime.cacheStatus(projectPath)));

  server.registerTool("create_proxies", {
    description: "Queue proxies, thumbnails, and waveforms for selected media.",
    inputSchema: z.object({ projectPath: z.string(), mediaIds: z.array(z.string()).optional() }), annotations: { destructiveHint: false, openWorldHint: false }
  }, async ({ projectPath, mediaIds }) => invoke(() => runtime.createMediaArtifacts(projectPath, mediaIds)));

  server.registerTool("extract_frames", {
    description: "Queue exact-time frame extraction for a media asset.",
    inputSchema: z.object({ projectPath: z.string(), mediaId: z.string(), timesTick: z.array(z.number().int().nonnegative()).min(1).max(100) }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath, mediaId, timesTick }) => invoke(() => runtime.extractFrames(projectPath, mediaId, timesTick)));

  server.registerTool("apply_timeline_transaction", {
    description: "Atomically apply ordered timeline commands with optimistic revision checking.",
    inputSchema: z.object({ ...projectRevision, commands: z.array(z.unknown()).min(1) }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, commands }) => invoke(() => runtime.apply(projectPath, expectedRevision, commands as ProjectCommand[])));

  server.registerTool("add_track", {
    description: "Add a video, audio, overlay, or caption track.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), trackType: z.enum(["video", "audio", "overlay", "caption"]), name: z.string().optional() }),
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, trackType, name }) => invoke(() => runtime.addTrack(projectPath, expectedRevision, sequenceId, trackType, name)));

  server.registerTool("update_track", {
    description: "Update track name, order, lock, mute, solo, visibility, gain, or pan.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), trackId: z.string(), patch: z.record(z.string(), z.unknown()) }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, trackId, patch }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "track.update", sequenceId, trackId, patch: patch as never }])));

  server.registerTool("remove_track", {
    description: "Remove a track, optionally removing all clips on it.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), trackId: z.string(), removeClips: z.boolean().default(false) }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, ...command }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "track.remove", ...command }])));

  server.registerTool("add_clip", {
    description: "Add a media, animation, color, or nested-sequence clip to a track.",
    inputSchema: z.object({
      ...projectRevision, sequenceId: z.string(), trackId: z.string(), name: z.string(), startTick: z.number().int().nonnegative(), durationTick: z.number().int().positive(),
      source: z.discriminatedUnion("type", [z.object({ type: z.literal("media"), mediaId: z.string() }), z.object({ type: z.literal("animation"), animationId: z.string() }), z.object({ type: z.literal("color"), color: z.string() }), z.object({ type: z.literal("sequence"), sequenceId: z.string() })]),
      mode: z.enum(["overwrite", "insert", "ripple", "replace"]).default("overwrite")
    }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async (input) => invoke(() => runtime.addClip({ ...input, source: input.source as ClipSource })));

  server.registerTool("move_clips", {
    description: "Move one or more clips while preserving their relative timing.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipIds: z.array(z.string()).min(1), targetTrackId: z.string(), startTick: z.number().int().nonnegative(), ripple: z.boolean().default(false) }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, ...command }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "clip.move", ...command }])));

  server.registerTool("trim_clip", {
    description: "Trim a clip at its in or out edge.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipId: z.string(), edge: z.enum(["in", "out"]), tick: z.number().int().nonnegative(), ripple: z.boolean().default(false) }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, ...command }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "clip.trim", ...command }])));

  server.registerTool("split_clip", {
    description: "Split a clip at an absolute timeline tick.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipId: z.string(), atTick: z.number().int().nonnegative(), rightClipId: z.string().default(() => randomUUID()) }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, ...command }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "clip.split", ...command }])));

  server.registerTool("remove_clips", {
    description: "Remove clips, optionally ripple-closing the removed span.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipIds: z.array(z.string()).min(1), ripple: z.boolean().default(false) }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, ...command }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "clip.remove", ...command }])));

  server.registerTool("update_clip", {
    description: "Update clip transforms, crop, playback rate, effects, audio, or metadata. Video effect types: color, brightness, blur, sharpen, vignette, chromaKey, grayscale, hflip, vflip, lut3d, mask, and backdropKey (removes a plain backdrop before transforms; parameters color (\"auto\" or #rrggbb), method, tolerance, softness, despill).",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipId: z.string(), patch: z.record(z.string(), z.unknown()) }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, clipId, patch }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "clip.update", sequenceId, clipId, patch: patch as never }])));

  server.registerTool("duplicate_clips", {
    description: "Duplicate related clips, automation and transitions with fresh IDs. Omitted offset appends after the selection; an explicit offset can overwrite its destination.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipIds: z.array(z.string()).min(1), offsetTick: z.number().int().optional() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, clipIds, offsetTick }) => invoke(async () => {
    const snapshot=await runtime.getSequence(projectPath,sequenceId) as {sequence:Sequence};
    const data=copyClipSelection(snapshot.sequence,clipIds),first=Math.min(...data.clips.map(clip=>clip.startTick));
    const at=offsetTick===undefined?Math.max(...data.clips.map(clip=>clip.startTick+clip.durationTick)):first+offsetTick;
    const {commands}=pasteClipSelection(sequenceId,data,at,ticksPerSample((await runtime.store(projectPath).read()).settings.sampleRate));
    return runtime.apply(projectPath,expectedRevision,commands);
  }));

  server.registerTool("group_clips", {
    description: "Group clips with a fresh ID when omitted; pass null to ungroup.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipIds: z.array(z.string()).min(1), groupId: z.string().nullable().optional() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, clipIds, groupId }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{type:"clip.relate",sequenceId,clipIds,relation:"group",relationshipId:groupId===undefined?randomUUID():groupId}])));

  server.registerTool("link_clips", {
    description: "Link clips with a fresh ID when omitted; pass null to unlink.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipIds: z.array(z.string()).min(1), linkedGroupId: z.string().nullable().optional() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, clipIds, linkedGroupId }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{type:"clip.relate",sequenceId,clipIds,relation:"link",relationshipId:linkedGroupId===undefined?randomUUID():linkedGroupId}])));

  server.registerTool("add_transition", {
    description: "Add a typed transition between two clips.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), transition: z.unknown() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, transition }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "transition.add", sequenceId, transition: transition as never }])));

  server.registerTool("update_transition", {
    description: "Update transition type, duration, or parameters.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), transitionId: z.string(), patch: z.record(z.string(), z.unknown()) }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, transitionId, patch }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "transition.update", sequenceId, transitionId, patch: patch as never }])));

  server.registerTool("remove_transition", {
    description: "Remove a transition.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), transitionId: z.string() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, ...command }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "transition.remove", ...command }])));

  server.registerTool("set_automation_lane", {
    description: "Create or replace tick-based property automation.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), lane: z.unknown() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, lane }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "automation.set", sequenceId, lane: lane as never }])));

  server.registerTool("add_marker", {
    description: "Add a timeline marker.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), marker: z.unknown() }), annotations: { destructiveHint: false, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, marker }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "marker.add", sequenceId, marker: marker as never }])));

  server.registerTool("add_caption", {
    description: "Add an editable, frame-aligned caption cue to a caption track.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), trackId: z.string(), captionId: z.string().default(() => randomUUID()), startTick: z.number().int().nonnegative(), durationTick: z.number().int().positive(), text: z.string().min(1), style: captionStyle.optional() }),
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, trackId, captionId, startTick, durationTick, text, style }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "caption.add", sequenceId, caption: { id: captionId, trackId, startTick, durationTick, text, style: style ?? { fontFamily: "Arial", fontSize: 54, color: "#ffffff", background: "#000000aa", position: "bottom", align: "center" } } }] )));

  server.registerTool("update_caption", {
    description: "Update caption timing, text, track, or visual style.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), captionId: z.string(), patch: z.object({ trackId: z.string(), startTick: z.number().int().nonnegative(), durationTick: z.number().int().positive(), text: z.string().min(1), style: captionStyle }).partial() }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, captionId, patch }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "caption.update", sequenceId, captionId, patch: patch as never }] )));

  server.registerTool("remove_captions", {
    description: "Remove one or more caption cues.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), captionIds: z.array(z.string()).min(1) }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, captionIds }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: "caption.remove", sequenceId, captionIds }] )));

  server.registerTool("get_generation_providers", {
    description: "List redacted direct-generation provider capabilities and configuration status. Credentials are never returned.",
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async () => invoke(() => runtime.getProviderStatus()));

  server.registerTool("list_generated_artifacts", {
    description: "List persisted narration, music, caption, and animation artifacts with every version, provenance record, timeline binding, and review status.",
    inputSchema: z.object({ projectPath: z.string().min(1) }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath }) => invoke(() => runtime.listGeneratedArtifacts(projectPath)));

  server.registerTool("generate_narration", {
    description: "Queue a narration draft for explicit review. autoActivate is opt-in. Audio is padded or trimmed to the requested slot; existing clip edits are preserved.",
    inputSchema: z.object({ ...generationScope, text: z.string().min(1), provider: z.enum(["openai", "elevenlabs"]), model: z.string().optional(), voiceId: z.string().optional(), language: z.string().optional(), seed: z.number().int().optional(), parameters: z.record(z.string(), z.unknown()).optional() }),
    annotations: { destructiveHint: true, openWorldHint: true }
  }, async ({ clipId, model, voiceId, language, seed, parameters, ...input }) => invoke(() => runtime.generateNarration({ ...input, ...(clipId ? { clipId } : {}), ...(model ? { model } : {}), ...(voiceId ? { voiceId } : {}), ...(language ? { language } : {}), ...(seed !== undefined ? { seed } : {}), ...(parameters ? { parameters } : {}) })));

  server.registerTool("generate_music", {
    description: "Queue a versioned ElevenLabs music draft for a bounded timeline slot.",
    inputSchema: z.object({ ...generationScope, prompt: z.string().min(1), model: z.string().optional(), seed: z.number().int().optional(), parameters: z.record(z.string(), z.unknown()).optional() }),
    annotations: { destructiveHint: true, openWorldHint: true }
  }, async ({ clipId, model, seed, parameters, ...input }) => invoke(() => runtime.generateMusic({ ...input, ...(clipId ? { clipId } : {}), ...(model ? { model } : {}), ...(seed !== undefined ? { seed } : {}), ...(parameters ? { parameters } : {}) })));

  server.registerTool("generate_captions", {
    description: "Transcribe a source media asset into editable, frame-aligned caption cues and store the transcript as a reviewable generated version.",
    inputSchema: z.object({ ...generationScope, sourceMediaId: z.string(), provider: z.enum(["openai", "elevenlabs"]), model: z.string().optional(), language: z.string().optional(), parameters: z.record(z.string(), z.unknown()).optional() }),
    annotations: { destructiveHint: true, openWorldHint: true }
  }, async ({ clipId: _clipId, model, language, parameters, ...input }) => invoke(() => runtime.generateCaptions({ ...input, ...(model ? { model } : {}), ...(language ? { language } : {}), ...(parameters ? { parameters } : {}) })));

  server.registerTool("generate_animation", {
    description: "Create a validated declarative animation draft. Timeline activation requires review unless autoActivate is explicitly true.",
    inputSchema: z.object({ ...generationScope, prompt: z.string().min(1), model: z.string().optional(), seed: z.number().int().optional(), parameters: z.record(z.string(), z.unknown()).optional() }),
    annotations: { destructiveHint: true, openWorldHint: true }
  }, async ({ clipId, model, seed, parameters, ...input }) => invoke(() => runtime.generateAnimation({ ...input, ...(clipId ? { clipId } : {}), ...(model ? { model } : {}), ...(seed !== undefined ? { seed } : {}), ...(parameters ? { parameters } : {}) })));

  server.registerTool("regenerate_generated_artifact", {
    description: "Regenerate all or a bounded relative region of a completed version. Persist unchanged source segments and timeline edits. Draft until review; autoActivate requires explicit opt-in.",
    inputSchema: z.object({ ...projectRevision, artifactId: z.string(), requestPatch: requestPatch.optional(), parentVersionId: z.string().optional(), autoActivate: z.boolean().optional(), region: z.object({offsetTick:z.number().int().nonnegative(),durationTick:z.number().int().positive()}).optional() }),
    annotations: { destructiveHint: true, openWorldHint: true }
  }, async ({ requestPatch: patch, ...input }) => invoke(() => runtime.regenerateGeneratedArtifact({ ...input, ...(patch ? { requestPatch: patch as Partial<GenerationRequest> } : {}) })));

  server.registerTool("review_generated_version", {
    description: "Activate, approve, or reject a generated version. Activation swaps the bound source while preserving downstream clip edits; caption activation replaces only artifact-owned cues.",
    inputSchema: z.object({ ...projectRevision, artifactId: z.string(), versionId: z.string(), action: z.enum(["activate", "approve", "reject"]), reviewer: z.string().min(1), note: z.string().optional() }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ note, ...input }) => invoke(() => runtime.reviewGeneratedVersion({ ...input, ...(note ? { note } : {}) })));

  server.registerTool("set_animation", {
    description: "Create or replace a deterministic declarative animation document.",
    inputSchema: z.object({ ...projectRevision, animation: z.unknown() }),
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, animation }) => invoke(() => runtime.setAnimation(projectPath, expectedRevision, animation as AnimationDocument)));

  server.registerTool("get_animation", {
    description: "Read a declarative or HTML animation document.",
    inputSchema: z.object({ projectPath: z.string(), animationId: z.string() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath, animationId }) => invoke(() => runtime.getAnimation(projectPath, animationId)));

  server.registerTool("validate_animation", {
    description: "Validate an animation against the canonical schema and project references without mutating the project.",
    inputSchema: z.object({ projectPath: z.string(), animation: z.unknown() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ projectPath, animation }) => invoke(() => runtime.validateAnimation(projectPath, animation as AnimationDocument)));

  server.registerTool("create_animation_clip", {
    description: "Atomically store an animation and add it as an ordinary timeline clip.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), trackId: z.string(), startTick: z.number().int().nonnegative(), animation: z.unknown(), mode: z.enum(["overwrite", "insert", "ripple", "replace"]).default("overwrite") }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ animation, ...input }) => invoke(() => runtime.createAnimationClip({ ...input, animation: animation as AnimationDocument })));

  server.registerTool("import_html_animation", {
    description: "Create a self-contained offline HTML5 animation and add it to the timeline. HTML may define window.renderFrame(state).",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), trackId: z.string(), name: z.string(), html: z.string().min(1), startTick: z.number().int().nonnegative(), durationTick: z.number().int().positive(), seed: z.number().int().default(1) }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision, sequenceId, trackId, name, html, startTick, durationTick, seed }) => invoke(async () => {
    const result = await runtime.getProject(projectPath) as { project: { settings: { raster: { width: number; height: number } } } };
    const animation: AnimationDocument = { id: randomUUID(), name, html, durationTick, canvas: { ...result.project.settings.raster, background: "transparent" }, seed, mode: "html", nodes: [], operations: [] };
    return runtime.createAnimationClip({ projectPath, expectedRevision, sequenceId, trackId, startTick, animation });
  }));

  server.registerTool("add_title", {
    description: "Add an editable animated title clip.",
    inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), trackId: z.string(), text: z.string(), startTick: z.number().int().nonnegative(), durationTick: z.number().int().positive(), fontSize: z.number().positive().optional(), color: z.string().optional() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ fontSize, color, ...input }) => invoke(() => runtime.addTitle({ ...input, ...(fontSize !== undefined ? { fontSize } : {}), ...(color !== undefined ? { color } : {}) })));

  server.registerTool("render_animation_preview", {
    description: "Queue an exact-frame lossless preview render for an animation document.",
    inputSchema: z.object({ projectPath: z.string(), animationId: z.string(), outputPath: z.string() }), annotations: { destructiveHint: false, openWorldHint: false }
  }, async (input) => invoke(() => runtime.renderAnimationPreview(input)));

  server.registerTool("undo", {
    description: "Undo the latest project transaction.", inputSchema: projectRevision,
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision }) => invoke(() => runtime.undo(projectPath, expectedRevision)));

  server.registerTool("redo", {
    description: "Redo the latest undone project transaction.", inputSchema: projectRevision,
    annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ projectPath, expectedRevision }) => invoke(() => runtime.redo(projectPath, expectedRevision)));

  server.registerTool("get_export_capabilities",{description:"List built-in export formats and real one-frame encoder probes. Compiled and currently usable hardware are reported separately.",inputSchema:z.object({}),annotations:{readOnlyHint:true,openWorldHint:false}},async()=>invoke(()=>runtime.getExportCapabilities()));

  const alphaSource = {
    projectPath: z.string().min(1).optional().describe("Project folder; required with mediaId or sequenceId."),
    mediaId: z.string().optional().describe("A video or image asset in the project."),
    filePath: z.string().optional().describe("Any local video or image file (no project needed).")
  };
  const backdropKey = {
    removeBackdrop: z.boolean().optional().describe("Remove a plain backdrop colour. Defaults to true when the source has no transparency of its own (false for sequences)."),
    backdropColor: z.string().optional().describe("Backdrop colour as #rrggbb, 0xrrggbb or a basic colour name. Default \"auto\" reads it from the frame corners."),
    keyMethod: z.enum(["auto", "chroma", "color"]).optional().describe("chroma keys on hue (green/blue/magenta screens); color keys on full colour distance (white/grey/black backdrops). auto picks one."),
    tolerance: z.number().min(0.01).max(1).optional().describe("How far a colour may be from the backdrop and still be removed. Default 0.15."),
    softness: z.number().min(0).max(1).optional().describe("Width of the soft edge between removed and kept colours. Default 0.08."),
    despill: z.number().min(0).max(1).optional().describe("How strongly the backdrop tint is pulled out of the subject's edges. Default 1; 0 turns it off.")
  };

  server.registerTool("detect_backdrop_color", {
    description: "Read the plain backdrop colour of a clip or image from its frame corners. Returns the colour, the suggested key method, and how even the backdrop is.",
    inputSchema: z.object({ ...alphaSource, atTick: z.number().int().nonnegative().optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async (input) => invoke(() => runtime.detectBackdrop(input)));

  server.registerTool("export_alpha_loop", {
    description: "Queue one job that removes a plain backdrop, makes the clip loop without a visible jump, and exports a see-through WebM (VP9 with alpha, plays transparently in browsers), plus optional see-through PNG stills. Works on a project media asset, a whole project sequence, or a file. The result reports the exact frame count and duration and includes transparency and loop-seam QC.",
    inputSchema: z.object({
      ...alphaSource,
      sequenceId: z.string().optional().describe("Render this project sequence over transparency and loop it (use backdropKey clip effects to remove backdrops on the timeline)."),
      outputPath: z.string().min(1).describe("Destination .webm file."),
      ...backdropKey,
      loopMode: z.enum(["crossfade", "pingpong", "none"]).default("crossfade").describe("crossfade fades the end into the start; pingpong plays forward then backward; none keeps the clip as it is."),
      crossfadeFrames: z.number().int().min(1).max(240).optional().describe("Cross-fade length. Default: about a quarter second, and only when the end does not already flow into the start."),
      dropDuplicateEndFrame: z.boolean().optional().describe("Drop the final frame. Default: only when it repeats the first frame."),
      startTick: z.number().int().nonnegative().optional().describe("Start of the source range to use."),
      durationTick: z.number().int().positive().optional().describe("Length of the source range to use."),
      stillTimesTick: z.array(z.number().int().nonnegative()).max(50).optional().describe("Times within the finished loop to save as see-through PNG stills next to the WebM."),
      crf: z.number().int().min(4).max(63).optional().describe("VP9 quality, lower is better. Default 30.")
    }),
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async (input) => invoke(() => runtime.alphaLoop(input)));

  server.registerTool("export_alpha_still", {
    description: "Queue a see-through PNG of one frame. Removes a plain backdrop first unless the source is already transparent, so it is also a quick way to try key settings before exporting a loop.",
    inputSchema: z.object({ ...alphaSource, atTick: z.number().int().nonnegative(), outputPath: z.string().min(1).describe("Destination .png file."), ...backdropKey }),
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async (input) => invoke(() => runtime.alphaStill(input)));

  server.registerTool("check_alpha", {
    description: "Queue a transparency QC of a video or image file: alpha channel present and decodable, corners see-through in every frame, subject still solid, and with loop=true that the last frame flows into the first.",
    inputSchema: z.object({ filePath: z.string().min(1), loop: z.boolean().optional() }),
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async (input) => invoke(() => runtime.alphaQc(input)));

  server.registerTool("render_sequence", {
    description: "Queue a saved sequence export, optionally using a frame-aligned video range or sample-aligned WAV range. Hardware fallback is explicit; export history records the actual encoder. See-through presets: web-vp9-alpha (WebM with transparency) and archive-ffv1-alpha (lossless with transparency).",
    inputSchema: z.object({ projectPath: z.string(), sequenceId: z.string(), presetId: z.string(), outputPath: z.string(),expectedRevision:z.number().int().nonnegative().optional(),...exportOptionsSchema.shape }),
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async (input) => invoke(() => runtime.render({projectPath:input.projectPath,sequenceId:input.sequenceId,presetId:input.presetId,outputPath:input.outputPath,...(input.expectedRevision!==undefined?{expectedRevision:input.expectedRevision}:{}),...parseExportOptions(input)})));

  server.registerTool("run_qc", {
    description: "Queue full-decode QC with raster, duration, faststart, loudness, peak, and checksum checks. Files with transparency also get the see-through checks from check_alpha.",
    inputSchema: z.object({ projectPath: z.string(), sequenceId: z.string(), filePath: z.string() }),
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async (input) => invoke(() => runtime.qc(input)));

  server.registerTool("list_jobs", {
    description: "List render, proxy, waveform, animation, see-through (alpha), and QC jobs.",
    annotations: { readOnlyHint: true, openWorldHint: false }
  }, async () => invoke(async () => ({ success: true, jobs: runtime.jobs.list() })));

  server.registerTool("get_job", {
    description: "Get one background job and its result or structured error.",
    inputSchema: z.object({ jobId: z.string() }), annotations: { readOnlyHint: true, openWorldHint: false }
  }, async ({ jobId }) => invoke(async () => {
    const job = runtime.jobs.get(jobId);
    if (!job) throw new StudioException("JOB_NOT_FOUND", `Job not found: ${jobId}`, "input");
    return { success: true, job };
  }));

  server.registerTool("cancel_job", {
    description: "Cancel a queued or running job and its process tree.",
    inputSchema: z.object({ jobId: z.string() }), annotations: { destructiveHint: true, openWorldHint: false }
  }, async ({ jobId }) => invoke(async () => ({ success: true, job: await runtime.jobs.cancel(jobId) })));

  server.registerTool("compose_video", {
    description: "High-level workflow: create a standalone project, import media in order, arrange clips, and optionally queue a render.",
    inputSchema: z.object({ name: z.string().min(1), projectPath: z.string().optional(), mediaPaths: z.array(z.string()).min(1), imageDurationSeconds: z.number().positive().default(5), outputPath: z.string().optional() }),
    annotations: { destructiveHint: false, openWorldHint: false }
  }, async ({ name, projectPath, mediaPaths, imageDurationSeconds, outputPath }) => invoke(() => runtime.compose({ name, mediaPaths, imageDurationSeconds, ...(projectPath ? { projectPath } : {}), ...(outputPath ? { outputPath } : {}) })));

  for (const name of Object.keys(featureSchemas) as FeatureName[]) {
    server.registerTool(name, { description: name.replaceAll("_", " "), inputSchema: featureSchemas[name], annotations: { readOnlyHint: name.startsWith("compare_") || name.startsWith("export_") || name.startsWith("inspect_"), destructiveHint: name==="retime_clip", openWorldHint: false } }, async (input: unknown) => invoke(() => invokeFeature(runtime, name, input)));
  }
  for (const kind of ["slip", "slide", "roll"] as const) {
    server.registerTool(`${kind}_clip`, { description: `${kind} a clip with validated source handles and locked-track protection. Roll/slide require ungrouped adjacent clips.`, inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), clipId: z.string(), ...(kind === "roll" ? { tick: z.number().int().nonnegative() } : { deltaTick: z.number().int() }) }), annotations: { destructiveHint: true, openWorldHint: false } }, async ({ projectPath, expectedRevision, ...command }) => invoke(() => runtime.apply(projectPath, expectedRevision, [{ type: `clip.${kind}`, ...command } as ProjectCommand])));
  }
  server.registerTool("remove_timeline_gap", { description: "Close an empty global range, shifting clips, captions, markers and automation while preserving tracks.", inputSchema: z.object({ ...projectRevision, sequenceId: z.string(), startTick: z.number().int().nonnegative(), endTick: z.number().int().positive() }), annotations: { destructiveHint: true, openWorldHint: false } }, async ({projectPath,expectedRevision,...command}) => invoke(() => runtime.apply(projectPath,expectedRevision,[{type:"gap.remove",...command}])));
  server.registerTool("set_audio_master",{description:"Process the combined voice/music mix once, after track buses. Nested sequences retain their own master processing.",inputSchema:z.object({...projectRevision,sequenceId:z.string(),master:AudioMasterSchema}),annotations:{destructiveHint:true,openWorldHint:false}},async({projectPath,expectedRevision,...command})=>invoke(()=>runtime.apply(projectPath,expectedRevision,[{type:"audio.master.set",...command}])));
  server.registerTool("duck_audio_under_voice",{description:"Apply sample-aligned music ducking under enabled voice clip regions, with attack/release ramps. This follows timeline regions, not speech detection; reapply after changing voice timing.",inputSchema:z.object({...projectRevision,sequenceId:z.string(),musicTrackId:z.string(),voiceTrackIds:z.array(z.string()).min(1).max(1000),attenuationDb:z.number().min(-60).max(0),attackTick:z.number().int().nonnegative(),releaseTick:z.number().int().nonnegative()}),annotations:{destructiveHint:true,openWorldHint:false}},async({projectPath,expectedRevision,...command})=>invoke(()=>runtime.apply(projectPath,expectedRevision,[{type:"audio.duck",...command}])));
  server.registerTool("set_audio_parameter_range", {
    description:"Set pan or an existing numeric effect parameter over an exact sample interval. Stateful processing retains full history; surrounding program samples are preserved. Hold ranges only, at most 16 distinct setting combinations.",
    inputSchema:z.object({...projectRevision,sequenceId:z.string(),targetType:z.enum(["clip","track"]),targetId:z.string(),parameter:z.enum(["pan","effect"]),effectId:z.string().optional(),parameterKey:z.string().optional(),startTick:z.number().int().nonnegative(),endTick:z.number().int().positive(),value:z.number().finite()}),
    annotations:{destructiveHint:true,openWorldHint:false}
  },async({projectPath,expectedRevision,effectId,parameterKey,...command})=>invoke(()=>runtime.apply(projectPath,expectedRevision,[{type:"audio.parameter.range",...command,...(effectId?{effectId}:{}),...(parameterKey?{parameterKey}:{})}])));
  server.registerTool("set_audio_gain_range", { description: "Apply sample-aligned additive gain/ducking over a timeline range; preview and export evaluate it per sample.", inputSchema: z.object({ ...projectRevision, sequenceId:z.string(), targetType:z.enum(["clip","track"]),targetId:z.string(),startTick:z.number().int().nonnegative(),endTick:z.number().int().positive(),gainDb:z.number().min(-120).max(24),laneId:z.string().optional() }), annotations:{destructiveHint:true,openWorldHint:false} }, async ({projectPath,expectedRevision,laneId,...command})=>invoke(()=>runtime.apply(projectPath,expectedRevision,[{type:"audio.gain.range",...command,...(laneId?{laneId}:{})}])));
  server.registerTool("edit_animation", {
    description:"Atomically add, update, remove or reorder individual animation nodes/operations. Unmentioned scene objects are preserved.",
    inputSchema:z.object({...projectRevision,animationId:z.string(),edits:z.array(z.discriminatedUnion("type",[
      z.object({type:z.literal("animation.node.add"),node:AnimationNodeSchema}),
      z.object({type:z.literal("animation.node.update"),nodeId:z.string(),patch:AnimationNodeSchema.pick({name:true,properties:true,transform:true}).partial().extend({parentId:z.string().nullable().optional()})}),
      z.object({type:z.literal("animation.node.remove"),nodeId:z.string(),cascade:z.boolean().default(false)}),
      z.object({type:z.literal("animation.operation.add"),operation:AnimationOperationSchema}),
      z.object({type:z.literal("animation.operation.update"),operationId:z.string(),patch:AnimationOperationSchema.omit({id:true}).partial()}),
      z.object({type:z.literal("animation.operation.remove"),operationId:z.string()}),
      z.object({type:z.literal("animation.operations.reorder"),operationIds:z.array(z.string()).max(1000)})
    ])).min(1).max(100)}),annotations:{destructiveHint:true,openWorldHint:false}
  },async({projectPath,expectedRevision,animationId,edits})=>invoke(()=>runtime.apply(projectPath,expectedRevision,edits.map(edit=>({...edit,animationId})) as ProjectCommand[])));
  server.registerTool("export_project_archive",{description:"Queue a cancellable, atomic checksummed portable project archive. Returns job/operation IDs; use get_job for the durable result.",inputSchema:z.object({...projectRevision,outputPath:z.string().min(1)}),annotations:{destructiveHint:false,openWorldHint:false}},async({projectPath,outputPath,expectedRevision})=>invoke(()=>queueArchive(runtime,"export",{projectPath,outputPath,expectedRevision})));
  server.registerTool("inspect_project_archive",{description:"Preview an archive manifest and schema migration before importing. This does not write files.",inputSchema:z.object({filePath:z.string().min(1)}),annotations:{readOnlyHint:true,openWorldHint:false}},async({filePath})=>invoke(()=>inspectProjectArchive(filePath)));
  server.registerTool("import_project_archive",{description:"Queue a cancellable, checksum-validated import into a new directory. Existing directories are rejected; get_job returns the completed project.",inputSchema:z.object({filePath:z.string().min(1),destinationPath:z.string().min(1)}),annotations:{destructiveHint:false,openWorldHint:false}},async({filePath,destinationPath})=>invoke(()=>queueArchive(runtime,"import",{filePath,destinationPath})));
  server.registerTool("queue_media_consolidation",{description:"Queue cancellable hash-verified consolidation of linked media. Poll get_job; canonical project changes only after copies verify.",inputSchema:z.object({...projectRevision,mediaIds:z.array(z.string()).max(10000).optional()}),annotations:{destructiveHint:false,openWorldHint:false}},async({mediaIds,...input})=>invoke(()=>runtime.queueConsolidation({...input,...(mediaIds?{mediaIds}:{})})));
  server.registerTool("list_export_history",{description:"List saved export snapshots, input/output hashes and publication outcomes for a project.",inputSchema:z.object({projectPath:z.string()}),annotations:{readOnlyHint:true,openWorldHint:false}},async({projectPath})=>invoke(()=>listExportHistory(runtime.config,projectPath)));
  server.registerTool("get_export_history",{description:"Read a saved export project snapshot, preset, source hashes and exact application/FFmpeg environment.",inputSchema:z.object({exportId:z.string().uuid()}),annotations:{readOnlyHint:true,openWorldHint:false}},async({exportId})=>invoke(()=>getExportHistory(runtime.config,exportId)));
  server.registerTool("reproduce_export",{description:"Queue the saved snapshot without changing the current project. Rejects changed source hashes or application/FFmpeg environment.",inputSchema:z.object({projectPath:z.string(),exportId:z.string().uuid(),outputPath:z.string()}),annotations:{destructiveHint:false,openWorldHint:false}},async(input)=>invoke(()=>queueExport(runtime,{...input,reproduceId:input.exportId,sequenceId:'',presetId:''})));
  server.registerTool("list_archive_operations",{description:"Inspect persisted archive outcomes and interrupted-operation recovery before retrying.",annotations:{readOnlyHint:true,openWorldHint:false}},async()=>invoke(()=>listArchiveJobs(runtime.config)));
  return server;
}
