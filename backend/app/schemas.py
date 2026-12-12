from typing import Any
from pydantic import BaseModel

class LabCreate(BaseModel):
    code: str
    name: str

class CaseCreate(BaseModel):
    case_code: str
    patient_ref: str
    lab_id: int

class SampleCreate(BaseModel):
    sample_code: str
    case_id: int
    embryo_label: str
    sample_type: str = "embryo biopsy"

class TestCreate(BaseModel):
    case_id: int
    sample_id: int | None = None
    test_type: str
    result_status: str = "pending"
    notes: str | None = None

class KVValue(BaseModel):
    value: Any

class CellEditIn(BaseModel):
    sampleId: str
    embryo: str = ""
    column: str
    value: str = ""
    # The embryo's whole Samples > Embryo view row ([header, value] pairs), for the edits sheet.
    row: list[list[str]] = []


class NewSampleIn(BaseModel):
    sampleId: str
    patient: str
    test: str
    embryos: str = ""
    embryo: str = ""
    embryoNames: list[str] = []
    receivedDate: str = ""
    biopsyDate: str = ""
    client: str = ""
    center: str = ""
    embryologist: str = ""
    controlTag: str = ""
    emptyTubes: str = ""
    trfReceived: str = ""
    remarks: str = ""
    month: str = ""
