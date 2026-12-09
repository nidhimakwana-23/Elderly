import React, { useState } from 'react';
import { MedicineLog, MedicineStatus } from '../../types/medication';
import { Check, CheckCircle, XCircle, Clock, Pill, Mic, AlertCircle } from 'lucide-react';

interface MedicineCardProps {
  log: MedicineLog;
  onUpdateStatus: (id: string, status: MedicineStatus, skippedReason?: string) => void;
}

export const MedicineCard: React.FC<MedicineCardProps> = ({ log, onUpdateStatus }) => {
  const [showSkipReason, setShowSkipReason] = useState(false);
  const [skipReason, setSkipReason] = useState('');

  const isTaken = log.status === 'Taken';
  const isNotTaken = log.status === 'Not Taken';
  const isPending = log.status === 'Pending';

  const getStatusColor = (status: MedicineStatus) => {
    switch (status) {
      case 'Taken':
        return 'bg-emerald-50 border-emerald-300 text-emerald-900';
      case 'Not Taken':
        return 'bg-rose-50 border-rose-300 text-rose-900';
      case 'Skipped':
        return 'bg-orange-50 border-orange-200 text-orange-800';
      case 'Missed':
        return 'bg-red-50 border-red-200 text-red-800';
      case 'Pending':
        return 'bg-amber-50 border-amber-200 text-amber-900';
      default:
        return 'bg-gray-50 border-gray-200 text-gray-800';
    }
  };

  const getIconColor = (status: MedicineStatus) => {
    switch (status) {
      case 'Taken':
        return 'text-emerald-600';
      case 'Not Taken':
        return 'text-rose-600';
      case 'Skipped':
        return 'text-orange-500';
      case 'Missed':
        return 'text-red-500';
      case 'Pending':
        return 'text-amber-600';
      default:
        return 'text-gray-500';
    }
  };

  const getStatusLabel = (status: MedicineStatus) => {
    switch (status) {
      case 'Taken':
        return 'TAKEN';
      case 'Not Taken':
        return 'NOT TAKEN';
      case 'Pending':
        return 'PENDING';
      case 'Skipped':
        return 'SKIPPED';
      case 'Missed':
        return 'MISSED';
      default:
        return String(status).toUpperCase();
    }
  };

  const handleCheckboxToggle = () => {
    if (isTaken) {
      onUpdateStatus(log.id, 'Pending');
    } else {
      onUpdateStatus(log.id, 'Taken');
    }
  };

  const handleSkipSubmit = () => {
    onUpdateStatus(log.id, 'Skipped', skipReason);
    setShowSkipReason(false);
  };

  return (
    <div
      data-testid={`medicine-card-${log.id}`}
      className={`p-4 sm:p-5 rounded-xl border-2 mb-4 transition-all duration-300 ${getStatusColor(log.status)} shadow-sm hover:shadow-md flex flex-col md:flex-row gap-4 items-start md:items-center justify-between`}
    >
      <div className="flex gap-3 sm:gap-4 items-start w-full md:w-auto">
        {/* Elderly-friendly large adherence checkbox */}
        <label
          className="flex items-center justify-center cursor-pointer mt-1 shrink-0"
          title={isTaken ? 'Marked as Taken' : 'Mark as Taken'}
        >
          <input
            type="checkbox"
            checked={isTaken}
            onChange={handleCheckboxToggle}
            aria-label={`Mark ${log.medicineName} as taken`}
            className="sr-only"
          />
          <span
            className={`w-8 h-8 rounded-lg border-2 flex items-center justify-center transition-colors ${
              isTaken
                ? 'bg-emerald-600 border-emerald-600 text-white shadow-sm'
                : 'bg-white border-gray-400 hover:border-indigo-500'
            }`}
          >
            {isTaken && <Check size={20} strokeWidth={3} />}
          </span>
        </label>

        <div className={`p-3 rounded-full bg-white shadow-sm shrink-0 ${getIconColor(log.status)}`}>
          {isTaken ? (
            <CheckCircle size={24} />
          ) : isNotTaken ? (
            <AlertCircle size={24} />
          ) : (
            <Pill size={24} />
          )}
        </div>

        <div className="flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-bold text-lg sm:text-xl">{log.medicineName}</h3>
            <span
              className={`text-xs font-extrabold tracking-wide px-2.5 py-0.5 rounded-full ${
                isTaken
                  ? 'bg-emerald-600 text-white'
                  : isNotTaken
                  ? 'bg-rose-600 text-white'
                  : isPending
                  ? 'bg-amber-500 text-white'
                  : 'bg-gray-600 text-white'
              }`}
            >
              {getStatusLabel(log.status)}
            </span>
          </div>

          <p className="text-sm sm:text-base opacity-85 mb-1">{log.dosage}</p>

          <div className="flex flex-wrap items-center gap-3 text-sm font-medium">
            <span className="inline-flex items-center gap-1.5">
              <Clock size={16} />
              <span>Scheduled: {log.scheduledTime}</span>
            </span>

            {isTaken && log.takenTime && (
              <span className="inline-flex items-center gap-1 text-xs sm:text-sm font-semibold bg-emerald-100 text-emerald-800 px-2.5 py-0.5 rounded-full border border-emerald-200">
                <Check size={14} strokeWidth={3} />
                Confirmed at {log.takenTime}
              </span>
            )}

            {log.inputMethod === 'VOICE' && (
              <span
                className="inline-flex items-center gap-1 text-xs font-semibold bg-indigo-100 text-indigo-800 px-2.5 py-0.5 rounded-full border border-indigo-200"
                title={log.recognizedText ? `Spoken: "${log.recognizedText}"` : 'Updated by Voice'}
              >
                <Mic size={12} />
                Voice Updated
              </span>
            )}
          </div>

          {log.inputMethod === 'VOICE' && log.recognizedText && (
            <p className="text-xs mt-1.5 text-slate-600 italic">
              Heard: &ldquo;{log.recognizedText}&rdquo;
            </p>
          )}

          {log.status === 'Skipped' && log.skippedReason && (
            <p className="text-xs mt-1 italic opacity-80">
              Reason: {log.skippedReason}
            </p>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2 w-full md:w-auto mt-2 md:mt-0 shrink-0">
        <div className="flex justify-end gap-2">
          {(isPending || isNotTaken) && (
            <>
              <button
                onClick={() => onUpdateStatus(log.id, 'Taken')}
                className="flex items-center justify-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 text-white px-4 py-2.5 rounded-xl font-semibold transition-colors w-full md:w-auto text-base"
              >
                <CheckCircle size={18} />
                <span>Take</span>
              </button>
              {isPending && (
                <button
                  onClick={() => setShowSkipReason(!showSkipReason)}
                  className="flex items-center justify-center gap-1.5 bg-orange-500 hover:bg-orange-600 text-white px-4 py-2.5 rounded-xl font-semibold transition-colors w-full md:w-auto text-base"
                >
                  <XCircle size={18} />
                  <span>Skip</span>
                </button>
              )}
            </>
          )}
          {!isPending && !isNotTaken && (
            <div className="font-bold text-base px-4 py-2 bg-white bg-opacity-75 rounded-xl flex items-center gap-1.5">
              {isTaken && <CheckCircle size={18} className="text-emerald-600" />}
              <span>{getStatusLabel(log.status)}</span>
            </div>
          )}
        </div>

        {showSkipReason && (
          <div className="flex gap-2 mt-2">
            <input
              type="text"
              placeholder="Reason for skipping?"
              className="px-3 py-2 text-sm rounded border border-orange-300 focus:outline-none focus:ring focus:ring-orange-200 flex-1 bg-white"
              value={skipReason}
              onChange={(e) => setSkipReason(e.target.value)}
            />
            <button
              onClick={handleSkipSubmit}
              className="bg-orange-600 hover:bg-orange-700 text-white px-3 py-2 rounded text-sm font-medium transition-colors"
            >
              Confirm
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
