import axiosInstance from './axiosInstance'

export const submitEvaluation = (data) =>
  axiosInstance.post('/api/evaluations/', data)

export const getEvaluation = (answerSheetId, role = 'assessor') =>
  axiosInstance.get(`/api/evaluations/${answerSheetId}/`, { params: { role } })

export const amendMarks = (evaluationId, data) =>
  axiosInstance.patch(`/api/evaluations/${evaluationId}/amend-marks/`, data)

export const saveDraft = (data) =>
  axiosInstance.patch('/api/evaluations/draft/', data)

export const getPdfStatus = (evaluationId) =>
  axiosInstance.get(`/api/evaluations/${evaluationId}/pdf-status/`)

// Critical Assessment (high-score auto-moderation)
export const verifyHighScore = (sheetId, data) =>
  axiosInstance.post(`/api/evaluations/${sheetId}/verify-high-score/`, data)

export const correctCriticalMarks = (sheetId, data) =>
  axiosInstance.post(`/api/evaluations/${sheetId}/correct-critical-marks/`, data)

// Question-level Quality Check (QC)
export const getQCPapers = (params) =>
  axiosInstance.get('/api/evaluations/qc/papers/', { params })

export const getQCPaperDetail = (sheetId) =>
  axiosInstance.get(`/api/evaluations/qc/papers/${sheetId}/`)

export const createQCFlags = (sheetId, data) =>
  axiosInstance.post(`/api/evaluations/qc/papers/${sheetId}/flag/`, data)

export const getMyQCPapers = () =>
  axiosInstance.get('/api/evaluations/qc/my-papers/')

export const submitQCCorrection = (sheetId, data) =>
  axiosInstance.post(`/api/evaluations/qc/papers/${sheetId}/submit-correction/`, data)
