import { connectionGET } from '@/lib/connection-handler';
export const dynamic='force-dynamic';
export async function GET(request:Request){return connectionGET(request);}
