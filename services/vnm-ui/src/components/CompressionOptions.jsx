import { useEffect, useState } from 'react';
import api from '../hooks/useApi';

export default function CompressionOptions({ gameId, onChange, dark = false }) {
  const [info, setInfo] = useState(null);
  const [checked, setChecked] = useState(true);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setInfo(null);
    onChange({ compressAssets: true, forceRecompress: false, ready: false });
    api.get(`/library/${gameId}/compression`, { signal: controller.signal }).catch(() => ({ compressed: null, reusableImages: 0 })).then(result => {
      if (!active) return;
      setInfo(result); setChecked(!result.reusableImages);
      onChange({ compressAssets: true, forceRecompress: false, ready: true });
    });
    return () => { active = false; controller.abort(); };
  }, [gameId, onChange]);
  const reusable = info?.reusableImages > 0;
  return <div className="mb-4 text-left">
    <label className={`flex items-center gap-2 cursor-pointer select-none text-xs ${dark ? 'text-gray-200' : 'text-gray-700 dark:text-gray-200'}`}>
      <input type="checkbox" disabled={!info} checked={checked} onChange={event => {
        const value = event.target.checked; setChecked(value);
        onChange({ compressAssets: reusable || value, forceRecompress: reusable && value, ready: true });
      }} className="w-3.5 h-3.5 rounded border-gray-400 text-blue-600 disabled:opacity-50" />
      {reusable ? 'Force recompress assets' : 'Compress assets'}
    </label>
    <p className={`text-[11px] mt-1 pl-5 ${dark ? 'text-gray-400' : 'text-gray-500 dark:text-gray-400'}`}>
      {reusable ? 'Leave unchecked to reuse unchanged images from the published build. New or changed images are optimized as needed. Checking starts again from original files.' : 'Optimize images for a smaller web build. Temporary processing files are removed afterward.'}
    </p>
    <p className={`text-[11px] mt-0.5 pl-5 ${dark ? 'text-gray-400' : 'text-gray-500 dark:text-gray-400'}`}>
      {!info ? 'Checking asset compression…' : reusable ? `${info.reusableImages.toLocaleString()} previously optimized images available.` : info.compressed === false ? 'Published assets are not optimized.' : info.compressed ? 'Previous optimization recorded; no reusable image files available.' : 'No reusable compression record. Older builds need one tracked optimization build.'}
    </p>
  </div>;
}
