import type { Lang } from "./UploadPageClient";
import type { VideoUploadSession } from "@/lib/video-upload";

const labels: Record<string, [string, string]> = {
  uploading: ["开始上传", "Upload started"], queued: ["已排队", "Queued"],
  waiting_worker: ["等待节点", "Waiting for a worker"], sending: ["传送原片", "Transferring sources"],
  admitted: ["节点已接单", "Worker accepted"], receiving: ["接收原片", "Receiving sources"],
  sealed: ["原片已核对", "Sources verified"], processing: ["处理开始", "Processing started"],
  remote_processing: ["节点处理", "Worker processing"], probing: ["分析素材", "Inspecting media"],
  packaging: ["封装 HLS", "Packaging HLS"], transcoding: ["视频转码", "Transcoding"],
  converting_imf: ["转换 IMF", "Converting IMF"], converting_sdr: ["生成 SDR", "Generating SDR"],
  checking_media: ["校验音视频", "Checking media"], ready: ["结果已就绪", "Results ready"],
  retrieving: ["回传文件", "Retrieving files"], verifying_delivery: ["验收交付", "Verifying delivery"],
  storing: ["写入存储", "Storing files"], publishing: ["写入作品", "Publishing"],
  derivatives: ["处理其他版本", "Finishing renditions"], completed: ["已完成", "Completed"],
  interrupted: ["发布待核对", "Publication needs review"], canceled: ["已取消", "Canceled"],
  failed: ["处理失败", "Failed"], recovered: ["从日志恢复", "Recovered from journal"],
  resynced: ["已同步节点状态", "Worker state synchronized"], released: ["暂存已释放", "Staging released"]
};

export function VideoTaskActivity({ session, lang }: { session: VideoUploadSession; lang: Lang }) {
  const zh = lang === "zh";
  const name = (type: string) => labels[type.replace(/^worker\./, "")]?.[zh ? 0 : 1] ?? type;
  const live = session.activity;
  const host = live?.resources;
  return <>
    {live && <div className="field-note upload-transfer-details">
      <strong>{name(live.stage)}{live.percent != null && " · " + live.percent + "%"}</strong>
      {live.percent != null && <div className="upload-progress" role="progressbar" aria-label={name(live.stage)}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={live.percent}><span style={{ width: live.percent + "%" }} /></div>}
      {live.fps != null && live.fps > 0 && <> · {live.fps.toFixed(1)} fps</>}
      {live.speed != null && live.speed > 0 && <> · {live.speed.toFixed(2)}×</>}
      {live.bytesPerSecond != null && <> · {(live.bytesPerSecond / 1024 ** 2).toFixed(1)} MiB/s</>}
      {live.remainingSeconds != null && <> · {zh ? "本阶段剩余约 " : "Stage ETA "}{live.remainingSeconds} s</>}
      {host?.cpu != null && <> · CPU {host.cpu}%</>}
      {host?.memory != null && <> · RAM {host.memory}%</>}
      {host?.gpu != null && <> · GPU {host.gpu}%</>}
      {host?.gpuMemory != null && <> · VRAM {host.gpuMemory}%</>}
    </div>}
    {session.events && session.events.length > 1 && <details>
      <summary>{zh ? "任务记录" : "Task history"} · {session.events.length}</summary>
      <ol className="upload-file-status">
        {session.events.map(event => <li key={event.sequence}>
          <span>{event.type.startsWith("worker.") && (zh ? "节点 · " : "Worker · ")}{name(event.type)}
            {event.code && " · " + event.code}</span>
          <time dateTime={new Date(event.at).toISOString()}>{new Date(event.at).toLocaleTimeString(zh ? "zh-CN" : "en-US")}</time>
        </li>)}
      </ol>
    </details>}
  </>;
}
