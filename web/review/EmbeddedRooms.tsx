import { Review } from './Review';
import './style.css';

export default function EmbeddedRooms({ companyId }: { companyId: string }) {
  return <Review companyId={companyId} />;
}
