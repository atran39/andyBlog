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
  } catch {
    return new Response(
      JSON.stringify({
        configured: true,
        isPlaying: false,
        error: 'Unable to fetch listening status',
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
