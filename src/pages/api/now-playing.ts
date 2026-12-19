import type { APIRoute } from 'astro';
import { fetchNowPlaying } from '../../lib/feeds/listenbrainz';
import { MOCK_NOW_PLAYING } from '../../lib/mock-data';

export const GET: APIRoute = async () => {
  try {
    const data = await fetchNowPlaying();
    const payload = data.configured ? data : MOCK_NOW_PLAYING;

    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'public, s-maxage=60, stale-while-revalidate=30',
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({
        configured: true,
        isPlaying: false,
        error: err instanceof Error ? err.message : 'Unable to fetch ListenBrainz',
      }),
      {
        status: 200,
        headers: {
          'Content-Type': 'application/json',
          'Cache-Control': 'public, s-maxage=30',
        },
      },
    );
  }
};
