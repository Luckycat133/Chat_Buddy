import { formatTimeSeparator } from '../../../utils/formatTime';

export default function MessageTimeSeparator({ timestamp, language }) {
    return (
        <div className="flex justify-center my-6">
            <span className="px-3 py-1 bg-[var(--color-bg-active)] text-[var(--color-text-muted)] text-[11px] font-medium rounded-full shadow-sm">
                {formatTimeSeparator(timestamp, language)}
            </span>
        </div>
    );
}
