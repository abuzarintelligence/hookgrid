import assert from 'assert';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { createMcpServer } from '../src/server.js';
import { CONFIG } from '../src/config.js';
import { extractVideoId, computeVideoMetrics } from '../src/utils/ytdlp.js';

const execFileAsync = promisify(execFile);

async function createSyntheticTestVideo(outPath) {
  // 10s multi-scene video with:
  // - Scene 1 (0-3s): dark blue, 180Hz voice-like tone
  // - Scene 2 (3-6s): crimson red, 260Hz tone + 70Hz sub-bass impact at t=3.0s
  // - Scene 3 (6-10s): emerald green, 140Hz tone + 3500Hz click transient at t=6.0s + silence 8.0-9.2s
  const filterComplex = [
    'color=c=#1e3a8a:s=640x360:d=3[v0]',
    'color=c=#991b1b:s=640x360:d=3[v1]',
    'color=c=#065f46:s=640x360:d=4[v2]',
    '[v0][v1][v2]concat=n=3:v=1:a=0[vout]',
    'sine=frequency=180:duration=3:sample_rate=44100[a0]',
    'sine=frequency=70:duration=0.3:sample_rate=44100,volume=3.0[boom]',
    'sine=frequency=260:duration=3:sample_rate=44100,volume=0.5[a1base]',
    '[boom][a1base]amix=inputs=2:duration=longest[a1]',
    'sine=frequency=3500:duration=0.15:sample_rate=44100,volume=3.0[zing]',
    'sine=frequency=140:duration=2:sample_rate=44100,volume=0.4[a2base]',
    '[zing][a2base]amix=inputs=2:duration=longest[a2]',
    'anullsrc=r=44100:cl=mono:d=2[asil]',
    '[a0][a1][a2][asil]concat=n=4:v=0:a=1[aout]',
  ].join(';');

  await execFileAsync('ffmpeg', [
    '-y',
    '-filter_complex', filterComplex,
    '-map', '[vout]',
    '-map', '[aout]',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '30',
    '-c:a', 'aac',
    outPath,
  ], { timeout: 60000 });
}

async function rpcCall(baseUrl, method, params = {}, id = 1) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  assert.strictEqual(res.status, 200, `Expected 200 for ${method}`);
  const data = await res.json();
  assert(!data.error, `RPC error on ${method}: ${JSON.stringify(data.error)}`);
  return data.result;
}

async function main() {
  console.log('1. Testing unit helpers (extractVideoId, computeVideoMetrics)...');
  assert.strictEqual(extractVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  assert.strictEqual(extractVideoId('https://youtu.be/dQw4w9WgXcQ?t=12'), 'dQw4w9WgXcQ');
  assert.strictEqual(extractVideoId('https://www.youtube.com/shorts/abcdefghijk'), 'abcdefghijk');
  const metrics = computeVideoMetrics({
    id: 'test1234567',
    title: 'Test Video',
    view_count: 100000,
    like_count: 5000,
    comment_count: 500,
    channel_follower_count: 50000,
    duration: 45,
    timestamp: Math.floor(Date.now() / 1000) - 10 * 3600,
  });
  assert.strictEqual(metrics.is_short, true);
  assert.strictEqual(metrics.view_to_sub_ratio, 2);
  assert(metrics.vph > 9000 && metrics.vph < 11000, `Unexpected VPH: ${metrics.vph}`);

  console.log('2. Generating synthetic multi-scene MP4 with SFX/pitch/silence...');
  const testDir = path.join(CONFIG.ROOT_DIR, 'tests');
  fs.mkdirSync(testDir, { recursive: true });
  const sampleVideo = path.join(testDir, 'sample_test_video.mp4');
  await createSyntheticTestVideo(sampleVideo);
  assert(fs.existsSync(sampleVideo), 'Sample video was not created');

  console.log('3. Starting MCP HTTP/SSE Server...');
  const server = createMcpServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  console.log(`   Server listening on ${baseUrl}`);

  try {
    console.log('4. Testing /health endpoint...');
    const healthRes = await fetch(`${baseUrl}/health`);
    const health = await healthRes.json();
    assert.strictEqual(health.status, 'ok');
    assert.strictEqual(health.tools_count, 25);

    console.log('5. Testing MCP initialize & tools/list...');
    const init = await rpcCall(baseUrl, 'initialize', {});
    assert.strictEqual(init.serverInfo.name, 'youtube-research-watcher-mcp');
    const toolsList = await rpcCall(baseUrl, 'tools/list', {});
    assert.strictEqual(toolsList.tools.length, 25);

    console.log('6. Testing yt_system_resources...');
    const sysRes = await rpcCall(baseUrl, 'tools/call', { name: 'yt_system_resources', arguments: {} });
    const sysData = JSON.parse(sysRes.content[0].text);
    assert(sysData.resources.cpus >= 1);
    assert(sysData.dynamic_concurrency.network >= 2);

    console.log('7. Testing yt_seo_audit...');
    const seoRes = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_seo_audit',
      arguments: {
        target_keyword: 'dark history',
        draft_title: '5 Dark History Secrets Nobody Told You',
        draft_description: 'In this dark history documentary we explore 00:00 Intro and 01:30 Story... '.repeat(5),
        draft_tags: ['dark history', 'history documentary', 'secrets', 'storytelling', 'history', 'facts', 'mystery', 'documentary'],
      },
    });
    const seoData = JSON.parse(seoRes.content[0].text);
    assert(seoData.seo_score >= 85, `Expected high SEO score, got ${seoData.seo_score}`);
    assert.strictEqual(seoData.grade, 'A');

    console.log('8. Testing yt_watch_video (async job_id + full Python pipeline)...');
    const watchStart = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_watch_video',
      arguments: {
        local_video_path: sampleVideo,
        force_rewatch: true,
        frame_interval_sec: 1.5,
      },
    });
    const startData = JSON.parse(watchStart.content[0].text);
    assert.strictEqual(startData.status, 'queued');
    assert(startData.job_id, 'Expected job_id');

    let statusData = null;
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const st = await rpcCall(baseUrl, 'tools/call', {
        name: 'yt_watch_status',
        arguments: { job_id: startData.job_id },
      });
      statusData = JSON.parse(st.content[0].text);
      if (statusData.status === 'completed' || statusData.status === 'failed') break;
    }
    assert.strictEqual(statusData.status, 'completed', `Watcher failed: ${statusData?.error}`);

    console.log('9. Testing yt_get_watch_audit (facts.md + audit.json + contact sheet image blocks)...');
    const auditRes = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_get_watch_audit',
      arguments: {
        video_id_or_url: startData.video_id,
        include_contact_sheets: true,
        include_full_json: true,
      },
    });
    assert(auditRes.content.length >= 3, 'Expected facts.md, full json, and contact sheet image');
    assert(auditRes.content[0].text.includes('# Video Watch Audit:'), 'facts.md header missing');
    const fullAudit = JSON.parse(auditRes.content[1].text);
    assert(fullAudit.visual_analysis.frames_extracted >= 5, 'Expected >= 5 extracted frames');
    assert(fullAudit.visual_analysis.scene_cuts_count >= 2, 'Expected >= 2 scene cuts detected');
    assert(fullAudit.audio_analysis.sfx_events.length >= 1, 'Expected >= 1 SFX event detected');
    assert(auditRes.content.some((c) => c.type === 'image' && c.mimeType === 'image/jpeg'), 'Expected image block for contact sheet');

    console.log('10. Testing JSON DB cache hit on duplicate yt_watch_video...');
    const watchCached = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_watch_video',
      arguments: { local_video_path: sampleVideo },
    });
    const cachedData = JSON.parse(watchCached.content[0].text);
    assert.strictEqual(cachedData.status, 'cached');
    assert.strictEqual(cachedData.already_watched, true);

    console.log('11. Testing yt_list_audits...');
    const listRes = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_list_audits',
      arguments: { limit: 10 },
    });
    const listData = JSON.parse(listRes.content[0].text);
    assert(listData.total >= 1);


    console.log('12. Testing yt_get_watch_frames (frame-by-frame MCP image blocks)...');
    const framesRes = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_get_watch_frames',
      arguments: { video_id_or_url: startData.video_id, limit: 4 },
    });
    const framesMeta = JSON.parse(framesRes.content[0].text);
    assert(framesMeta.returned_count >= 4, 'Expected >= 4 frames');
    assert(framesRes.content.filter((c) => c.type === 'image').length >= 4, 'Expected >= 4 image blocks');

    console.log('13. Testing yt_save_watch_facts (storing caller LLM facts)...');
    const saveRes = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_save_watch_facts',
      arguments: {
        video_id_or_url: startData.video_id,
        llm_facts_markdown: '- **Hook**: Strong color contrast cut at 00:03.00 synced with sub-bass boom.',
        structured_notes: { hook_rating: 9 },
      },
    });
    const saveData = JSON.parse(saveRes.content[0].text);
    assert.strictEqual(saveData.saved, true);

    console.log('14. Testing yt_channel_thumbnail_grid (4x4 grid builder with pre-cached thumbnails)...');
    const thumbDir = path.join(CONFIG.DATA_DIR, 'thumbnails');
    fs.mkdirSync(thumbDir, { recursive: true });
    const mockIds = Array.from({ length: 16 }, (_, i) => `mockvid_${String(i).padStart(3, '0')}`);
    const sampleFrame = path.join(CONFIG.DATA_DIR, 'audits', startData.video_id, 'frames', 'frame_00001.jpg');
    for (const id of mockIds) {
      fs.copyFileSync(sampleFrame, path.join(thumbDir, `${id}.jpg`));
    }
    const gridRes = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_channel_thumbnail_grid',
      arguments: { video_urls: mockIds, limit: 16 },
    });
    const gridMeta = JSON.parse(gridRes.content[0].text);
    assert.strictEqual(gridMeta.thumbnails_fetched, 16);
    assert.strictEqual(gridMeta.grid_count, 1);
    assert(gridRes.content.some((c) => c.type === 'image' && c.mimeType === 'image/jpeg'), 'Expected 4x4 grid image block');


    console.log('15. Testing yt_score_video_idea (Idea Success Probability + Why)...');
    const scoreRes = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_score_video_idea',
      arguments: {
        topic_or_title: '5 Hidden Dark History Secrets Nobody Told You',
        target_channel_subscribers: 10000,
        seed_videos: [
          { views: 250000, channel_subscribers: 15000, vph: 420 },
          { views: 180000, channel_subscribers: 8000, vph: 310 },
          { views: 95000, channel_subscribers: 12000, vph: 150 },
          { views: 60000, channel_subscribers: 90000, vph: 80 },
          { views: 120000, channel_subscribers: 20000, vph: 210 },
        ],
      },
    });
    const scoreData = JSON.parse(scoreRes.content[0].text);
    assert(scoreData.success_probability_pct >= 60, `Expected high probability, got ${scoreData.success_probability_pct}`);
    assert(Array.isArray(scoreData.why_breakdown) && scoreData.why_breakdown.length >= 4);

    console.log('16. Testing yt_compare_watch_audits (Editing Blueprint Diff)...');
    const cmpRes = await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_compare_watch_audits',
      arguments: { video_ids: [startData.video_id] },
    });
    const cmpData = JSON.parse(cmpRes.content[0].text);
    assert.strictEqual(cmpData.valid_audits, 1);
    assert(cmpData.blueprint_averages.cuts_per_minute > 0);

    console.log('17. Testing yt_watchlist_manage (add/list/remove)...');
    await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_watchlist_manage',
      arguments: { action: 'add', channel_url: 'https://www.youtube.com/@example', label: 'Example' },
    });
    const wlList = JSON.parse((await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_watchlist_manage',
      arguments: { action: 'list' },
    })).content[0].text);
    assert(wlList.total >= 1);
    await rpcCall(baseUrl, 'tools/call', {
      name: 'yt_watchlist_manage',
      arguments: { action: 'remove', channel_url: 'https://www.youtube.com/@example' },
    });

    console.log('18. Testing MCP prompts/list, prompts/get, resources/list, resources/read...');
    const promptsList = await rpcCall(baseUrl, 'prompts/list', {});
    assert.strictEqual(promptsList.prompts.length, 3);
    const promptGet = await rpcCall(baseUrl, 'prompts/get', { name: 'niche_finder_playbook', arguments: { niche: 'dark history' } });
    assert(promptGet.messages[0].content.text.includes('yt_score_video_idea'));
    const resList = await rpcCall(baseUrl, 'resources/list', {});
    assert(resList.resources.some((r) => r.uri === 'mcp://youtube-research/playbook'));
    const resRead = await rpcCall(baseUrl, 'resources/read', { uri: 'mcp://youtube-research/playbook' });
    assert(resRead.contents[0].text.includes('YouTube Research & Video Watcher MCP Playbook'));

    console.log('\nALL TESTS PASSED SUCCESSFULLY!');
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
